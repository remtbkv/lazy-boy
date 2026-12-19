// Lane 71754, lane 71738 row 8 (its finding 8): homePayloadCurrent ran payloadTzOffset against
// New York's offset while rebuildHomePayload runs it against the user's stored zone (`user_tz`).
// For a friend in Chicago (stored -360, New York -300 in December) the two differ by exactly 60,
// so the check answered "not current" forever and every harvest that landed nothing rebuilt the
// payload. The check now reads `user_tz` in the same statement, as the rebuild does.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { recordRecentPlays } from "@/lib/sync/history";
import { ownerStore } from "./owner-store";
import { resetStore } from "./adversarial/helpers";

const syncRecentPlays = async (
  sp: Parameters<typeof recordRecentPlays>[0],
  store: Parameters<typeof recordRecentPlays>[1],
) => ({ added: await recordRecentPlays(sp, store, await sp.recentlyPlayed(50)) });

const store = ownerStore();
type FakeSp = Parameters<typeof syncRecentPlays>[0];

describe("71738 row 8: a store in Chicago keeps its payload current", () => {
  const recent = [
    {
      track: { id: "c", title: "Song c", artist: "Artist", uri: "spotify:track:c", album: null, albumImage: null, durationMs: 180_000 },
      playedAt: "2026-12-09T14:00:00.000Z",
      contextType: null,
      contextUri: null,
    },
  ];
  const sp = { recentlyPlayed: async () => recent, contextName: async () => null } as unknown as FakeSp;

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    // Dec 9, 9 AM in Chicago (CST, -360); New York is -300.
    vi.setSystemTime(new Date("2026-12-09T15:00:00.000Z"));
    await resetStore();
    await store.setUserTz("America/Chicago");
  });
  afterEach(() => vi.useRealTimers());

  async function twoSteadyHarvests(): Promise<number> {
    expect((await syncRecentPlays(sp, store)).added).toBe(1);
    const built = new Set([(await store.getHomePayload())!.builtAt]);
    for (const at of ["2026-12-09T15:02:00.000Z", "2026-12-09T15:04:00.000Z"]) {
      vi.setSystemTime(new Date(at));
      expect((await syncRecentPlays(sp, store)).added).toBe(0);
      built.add((await store.getHomePayload())!.builtAt);
    }
    return built.size;
  }

  it("stored offset -360: two steady harvests after the landing one rebuild nothing (one build)", async () => {
    await store.setUserTzOffset(-360);
    expect(await twoSteadyHarvests()).toBe(1);
    expect((await store.getHomePayload())!.tzOffsetMinutes).toBe(-360);
    expect(await store.homePayloadCurrent()).toBe(true);
  });

  it("stored summer offset -300 in December: the rebuild takes Chicago's -360, and the check agrees", async () => {
    await store.setUserTzOffset(-300);
    expect(await twoSteadyHarvests()).toBe(1);
    expect((await store.getHomePayload())!.tzOffsetMinutes).toBe(-360);
    expect(await store.homePayloadCurrent()).toBe(true);
  });

  it("control: the browser reports Los Angeles (-480), so the payload is not current until rebuilt", async () => {
    await store.setUserTzOffset(-360);
    await syncRecentPlays(sp, store);
    await store.setUserTzOffset(-480);
    expect(await store.homePayloadCurrent()).toBe(false);
    vi.setSystemTime(new Date("2026-12-09T15:02:00.000Z"));
    await syncRecentPlays(sp, store);
    expect((await store.getHomePayload())!.tzOffsetMinutes).toBe(-480);
    expect(await store.homePayloadCurrent()).toBe(true);
  });
});
