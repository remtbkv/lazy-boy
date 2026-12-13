// Lane 70804 (hand mutants over history-actions.ts): two read caps no test pins.
//  - searchPlaysAction answers up to 500 plays (history-actions.ts:250 `searchHistory(q, 500)`);
//    made 50 it passes every test that names the file. It is the box's fallback while the
//    browser payloads load or after they fail (:242-244).
//  - dailyStatsAction reads up to 100000 days (:78), the "See all" strip; made 1000 it passes
//    every test that names the file (lane 70178's case plants a play 150 days back), and every
//    day card older than about 2.7 years would drop off See all.
// Real history-actions and db.ts over the throwaway local store (tests/setup.ts); the gate is a
// stand-in.
import { describe, expect, it, vi } from "vitest";

vi.mock("next/server", () => ({ after: () => {} }));
vi.mock("next/navigation", () => ({ unstable_rethrow: () => {} }));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => undefined }) }));
vi.mock("@/lib/auth", () => ({}));
vi.mock("@/lib/require-user", async () => {
  const { ownerUid } = await import("./owner-store");
  return { requireActionUser: async () => ({ uid: ownerUid(), admin: true }) };
});
vi.mock("@/lib/session", () => ({
  getSpotify: async () => ({ recentlyPlayed: async () => [], contextName: async () => null }),
}));

const { searchPlaysAction, dailyStatsAction } = await import("@/app/(app)/history-actions");
const { ownerStore } = await import("./owner-store");

const DAY = 86_400_000;
const rec = (id: string, playedAt: string) => ({
  trackId: id, name: `Song ${id}`, artist: "Artist", uri: `spotify:track:${id}`, album: null, albumImage: null,
  durationMs: 60_000, playedAt, contextType: null, contextUri: null,
});
const noonDaysAgo = (k: number) => {
  const d = new Date(Date.now() - k * DAY);
  d.setUTCHours(12, 0, 0, 0);
  return d.toISOString();
};

describe("70804: the history reads' caps", { shuffle: false }, () => {
  it("searchPlaysAction answers 500 of 501 matching plays", async () => {
    const plays = Array.from({ length: 501 }, (_, i) =>
      rec(`s${i}`, new Date(Date.parse("2026-11-01T00:00:00.000Z") + i * 60_000).toISOString()),
    );
    expect(await ownerStore().recordPlays(plays)).toBe(501);
    expect((await searchPlaysAction("Song s")).length).toBe(500);
  });

  it("dailyStatsAction(100000) reaches a play 1500 days back", async () => {
    expect(await ownerStore().recordPlays([rec("far", noonDaysAgo(1500))])).toBe(1);
    const all = await dailyStatsAction(100000);
    expect(all.map((d) => d.day)).toContain(noonDaysAgo(1500).slice(0, 10));
  });
});
