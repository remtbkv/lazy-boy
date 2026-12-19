// Lane 71754, lane 71738 row 3 (its finding 4): refreshHistoryAction reads its strip at 14 days
// whatever width the client sends. It read `days` up to 100000, so a strip left at "See all" re-read
// every play on each refresh (every 120 s, twice per song change, on visibility): 22,130 rows on a
// 7,376-play store by sqld's count against 6,008 at 14 (this lane's REPORT.md). den-home keeps the
// held cards older than the answer's oldest (keepOlderCards), so the strip keeps its width.
//
// Real history-actions and db.ts over the throwaway store; the gate and Spotify are stand-ins, as in
// tests/lane8575-day-strip-keeps-extended-width.test.ts.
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

const { refreshHistoryAction, dailyStatsAction } = await import("@/app/(app)/history-actions");
const { setBudgetMode } = await import("@/lib/db");
const { ownerStore } = await import("./owner-store");
const { keepOlderCards } = await import("@/lib/day-strip");

const DAY = 86_400_000;
const rec = (i: number, playedAt: string) => ({
  trackId: `t${i}`, name: `Song ${i}`, artist: "Artist", uri: `spotify:track:t${i}`, album: null, albumImage: null,
  durationMs: 60_000, playedAt, contextType: null, contextUri: null,
});
const noonDaysAgo = (k: number) => {
  const d = new Date(Date.now() - k * DAY);
  d.setUTCHours(12, 0, 0, 0);
  return d.toISOString();
};

describe("71738 row 3: the open tab's refresh reads 14 days of strip at any width", { shuffle: false }, () => {
  it("a play every second day for 60 days: the whole strip is 30 cards", async () => {
    await setBudgetMode("freeze");
    expect(await ownerStore().recordPlays(Array.from({ length: 30 }, (_, j) => rec(j, noonDaysAgo(2 + 2 * j))))).toBe(30);
    expect(await dailyStatsAction(100000)).toHaveLength(30);
  });

  it("a refresh sent at See all's width answers the 14-day window, as one sent at 14 does", async () => {
    const wide = await refreshHistoryAction(null, 100000, null);
    const narrow = await refreshHistoryAction(null, 14, null);
    expect(wide.ok).toBe(true);
    // Red before the fix: 30 cards, every play read.
    expect(wide.daily).toEqual(narrow.daily);
    expect(wide.daily.length).toBeLessThan(10);
  });

  it("the strip den-home holds at See all keeps its 30 cards across the refresh", async () => {
    const shown = await dailyStatsAction(100000);
    const r = await refreshHistoryAction(null, shown.length, null);
    expect(keepOlderCards(r.daily, shown).map((d) => d.day)).toEqual(shown.map((d) => d.day));
  });
});
