// Lane 71788, finding 71783-F1: the day strip emptied for a user with no play in the last 16 days. readDailyStats
// read plays since (days + 2) days before now and counted none older, so for a user whose newest play is older than
// that every reader answered `daily: []`: the stored Home payload, the page's inline read and the refresh, which
// Home takes as the whole strip (den-home.tsx setDaily(r.daily)). The fix: when the window holds nothing but its
// predecessor (the user's newest real play), the window is measured back from that play instead, so the strip is the
// user's last listening days. A user with a play inside the window reads exactly what they read before.
//
// Real store (tests/setup.ts's throwaway SQLite file, the owner's database), real db.ts and history-actions.ts. Only
// Date is faked, to a fixed now; next/headers (the tz cookie, offset 0) and the action gate are stubbed as in
// tests/history-refresh.test.ts.
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PlayRecord } from "@/lib/db";

vi.mock("next/headers", () => ({
  cookies: async () => ({ get: (n: string) => (n === "tzoffset" ? { name: n, value: "0" } : undefined) }),
  headers: async () => new Headers(),
}));
vi.mock("@/lib/require-user", async () => {
  const { mintUid } = await import("@/lib/identity");
  return { requireActionUser: async () => ({ uid: mintUid(process.env.OWNER_UID as string), admin: true }) };
});

const { refreshHistoryAction } = await import("@/app/(app)/history-actions");
const { ownerStore } = await import("./owner-store");
const { resetStore } = await import("./adversarial/helpers");

const NOW = Date.parse("2026-12-19T15:00:00.000Z");
let n = 0;
const play = (playedAt: string): PlayRecord => {
  n += 1;
  return {
    trackId: `t${n}`, name: `Song ${n}`, artist: "Artist", uri: `spotify:track:t${n}`, album: null, albumImage: null,
    durationMs: 180_000, playedAt, contextType: null, contextUri: null,
  };
};
/** The idle friend of the audit's scenario: three listening days, the newest Nov 29, three weeks before NOW. */
const IDLE = ["2026-11-27T20:00:00.000Z", "2026-11-28T20:00:00.000Z", "2026-11-29T20:00:00.000Z", "2026-11-29T21:00:00.000Z"];

async function at<T>(f: () => Promise<T>): Promise<T> {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  try {
    return await f();
  } finally {
    vi.useRealTimers();
  }
}

beforeEach(resetStore);

describe("71783-F1: the day strip of a user with no play in the last 16 days", () => {
  it("the strip is their last listening days, newest first", async () => {
    await ownerStore().recordPlays(IDLE.map(play));
    const daily = await at(() => ownerStore().getDailyStats(0, 14));
    console.log(`71783-F1 strip: ${JSON.stringify(daily.map((d) => [d.day, d.plays]))}`);
    expect(daily.map((d) => [d.day, d.plays])).toEqual([["2026-11-29", 2], ["2026-11-28", 1], ["2026-11-27", 1]]);
  });

  it("the refresh answers the same strip, and Today's view follows the newest of those days", async () => {
    await ownerStore().recordPlays(IDLE.map(play));
    const r = await at(() => refreshHistoryAction("latest", 14));
    console.log(`71783-F1 refresh: daily ${r.daily.length} cards, day ${r.day}, ${r.tracks?.length ?? 0} rows`);
    expect(r.ok).toBe(true);
    expect(r.daily.map((d) => d.day)).toEqual(["2026-11-29", "2026-11-28", "2026-11-27"]);
    expect(r.day).toBe("2026-11-29");
    expect(r.tracks?.length).toBe(2);
  });

  it("the stored Home payload opens on the newest listening day with its rows", async () => {
    await ownerStore().recordPlays(IDLE.map(play));
    const p = await at(() => ownerStore().rebuildHomePayload());
    expect(p.daily.map((d) => d.day)).toEqual(["2026-11-29", "2026-11-28", "2026-11-27"]);
    expect(p.initialDay).toBe("2026-11-29");
    expect(p.initialTracks.length).toBe(2);
  });

  it("(control) a user with a play inside the window reads only the window, as before", async () => {
    await ownerStore().recordPlays([...IDLE, "2026-12-18T20:00:00.000Z"].map(play));
    const daily = await at(() => ownerStore().getDailyStats(0, 14));
    expect(daily.map((d) => d.day)).toEqual(["2026-12-18"]);
  });

  it("(control) a store with no plays reads an empty strip", async () => {
    const daily = await at(() => ownerStore().getDailyStats(0, 14));
    expect(daily).toEqual([]);
  });
});
