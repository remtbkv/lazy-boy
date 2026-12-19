// Lane 70129: two inputs the sync's Home payload rebuild decision missed.
//
// 70114-4: syncRecentPlays records context names AFTER the plays "so newly resolved names are in
// the payload's From" (src/lib/sync/history.ts), but it rebuilt the payload only when plays landed
// or homePayloadCurrent() was false, and that compared only the newest play id. A name that fails
// transiently on the tick its play lands and resolves on a later tick that lands nothing stayed
// out of the payload: Home's first paint showed the bare type ("playlist").
//
// 70115-3: rebuildHomePayload buckets days with payloadTzOffset(stored user_tz_offset, New York's
// offset now) and records it as tzOffsetMinutes, but homePayloadCurrent never compared it. After
// /api/sync stored a new browser offset (a trip), a tick that landed nothing kept the old buckets.
//
// Fake Spotify (as tests/sync-history.test.ts), real db.ts over the throwaway local store
// (tests/setup.ts); Date pinned. Ported from the audits' red tests
// (lane70114-late-context-name-home-payload.test.ts, lane70115-payload-offset-current.test.ts).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { payloadTzOffset } from "@/lib/db";
import { recordRecentPlays } from "@/lib/sync/history";
// Lane 71710: production split main's syncRecentPlays. The cron's step reads recently-played
// (step.ts, after the bucket's cooldown check) and recordRecentPlays records what it read; this
// stands in for the pair.
const syncRecentPlays = async (
  sp: Parameters<typeof recordRecentPlays>[0],
  store: Parameters<typeof recordRecentPlays>[1],
) => ({ added: await recordRecentPlays(sp, store, await sp.recentlyPlayed(50)) });
import { ownerStore } from "./owner-store";
import { resetStore } from "./adversarial/helpers";

const store = ownerStore();
type FakeSp = Parameters<typeof syncRecentPlays>[0];

describe("70114-4: a context name resolved on a later tick reaches Home's payload", () => {
  const DAY = "2026-12-08";
  const GOOD = "spotify:playlist:good";
  const recent = [
    {
      track: { id: "s1", title: "Song s1", artist: "Artist", uri: "spotify:track:s1", album: null, albumImage: null, durationMs: 180_000 },
      playedAt: `${DAY}T10:00:00.000Z`,
      contextType: "playlist",
      contextUri: GOOD,
    },
  ];
  // "fail": a transient error (left unresolved); "gone": a permanent 403/404 (null name); "ok": the name.
  function fakeSp(answer: "fail" | "gone" | "ok"): FakeSp {
    return {
      recentlyPlayed: async () => recent,
      contextName: async () => {
        if (answer === "fail") throw new Error("transient 503");
        return answer === "gone" ? null : { name: "Good List", type: "playlist" };
      },
    } as unknown as FakeSp;
  }
  const payloadFrom = async () =>
    (await store.getHomePayload())?.initialTracks.find((r) => r.id === "s1")?.source;

  beforeEach(async () => {
    await resetStore();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(`${DAY}T12:00:00Z`));
  });
  afterEach(() => vi.useRealTimers());

  it("tick 1 lands the play with the name failing, tick 2 lands nothing and resolves it", async () => {
    const t1 = await syncRecentPlays(fakeSp("fail"), store);
    expect(t1.added).toBe(1);
    expect(await payloadFrom()).toBe("playlist");
    vi.setSystemTime(new Date(`${DAY}T12:02:00Z`));
    const t2 = await syncRecentPlays(fakeSp("ok"), store);
    expect(t2.added).toBe(0);
    expect(await store.getContextName(GOOD)).toBe("Good List");
    expect((await store.getPlaysByDay(DAY, 0)).find((r) => r.id === "s1")?.source).toBe("Good List");
    // Red at main: "playlist" (the payload was not rebuilt on tick 2).
    expect(await payloadFrom()).toBe("Good List");
  });

  it("control: the name resolves on the tick the play lands", async () => {
    await syncRecentPlays(fakeSp("ok"), store);
    expect(await payloadFrom()).toBe("Good List");
  });

  it("control: a later tick that records only a permanent failure (null name) does not rebuild", async () => {
    await syncRecentPlays(fakeSp("fail"), store);
    const built = (await store.getHomePayload())!.builtAt;
    vi.setSystemTime(new Date(`${DAY}T12:02:00Z`));
    expect((await syncRecentPlays(fakeSp("gone"), store)).added).toBe(0);
    expect(await store.getContextName(GOOD)).toBeNull();
    expect((await store.getHomePayload())!.builtAt).toBe(built);
  });
});

describe("70115-3: a tick after the offset moved rebuilds the Home payload with the new offset", () => {
  // 1:30 AM Dec 9 in New York (-300), 10:30 PM Dec 8 in Los Angeles (-480).
  const PLAYED = "2026-12-09T06:30:00.000Z";
  const recent = [
    {
      track: { id: "a", title: "Song a", artist: "Artist", uri: "spotify:track:a", album: null, albumImage: null, durationMs: 180_000 },
      playedAt: PLAYED,
      contextType: null,
      contextUri: null,
    },
  ];
  const sp = { recentlyPlayed: async () => recent, contextName: async () => null } as unknown as FakeSp;

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    // Dec 9, 10 AM in New York: EST, so New York's offset is -300.
    vi.setSystemTime(new Date("2026-12-09T15:00:00.000Z"));
    await resetStore();
  });
  afterEach(() => vi.useRealTimers());

  it("the browser now reports Los Angeles: the next tick (nothing new) moves the play to Dec 8", async () => {
    await store.setUserTzOffset(-300);
    expect((await syncRecentPlays(sp, store)).added).toBe(1);
    expect((await store.getHomePayload())!.daily.map((d) => d.day)).toEqual(["2026-12-09"]);
    // What /api/sync writes from the tzoffset cookie after the trip.
    await store.setUserTzOffset(-480);
    expect(payloadTzOffset(-480, -300)).toBe(-480);
    expect(await store.homePayloadCurrent()).toBe(false);
    expect((await syncRecentPlays(sp, store)).added).toBe(0);
    const p = (await store.getHomePayload())!;
    // Red at main: -300 and ["2026-12-09"].
    expect(p.tzOffsetMinutes).toBe(-480);
    expect(p.daily.map((d) => d.day)).toEqual(["2026-12-08"]);
    expect(await store.homePayloadCurrent()).toBe(true);
  });

  it("control: an unchanged offset keeps the payload current, so a tick that lands nothing does not rebuild", async () => {
    await store.setUserTzOffset(-300);
    await syncRecentPlays(sp, store);
    const built = (await store.getHomePayload())!.builtAt;
    expect(await store.homePayloadCurrent()).toBe(true);
    vi.setSystemTime(new Date("2026-12-09T15:02:00.000Z"));
    expect((await syncRecentPlays(sp, store)).added).toBe(0);
    expect((await store.getHomePayload())!.builtAt).toBe(built);
  });

  it("control: a stored offset 60 min from New York's (an unreported DST change) is the zone's, so the payload stays current", async () => {
    // A summer -240 still stored in December: payloadTzOffset gives New York's -300, which the
    // payload was built with, so a rebuild would change nothing.
    await store.setUserTzOffset(-240);
    await syncRecentPlays(sp, store);
    expect((await store.getHomePayload())!.tzOffsetMinutes).toBe(-300);
    expect(await store.homePayloadCurrent()).toBe(true);
  });
});
