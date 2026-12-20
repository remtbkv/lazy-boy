// Lane 70804 (hand mutants over history-actions.ts and sync/history.ts): refreshHistoryAction
// reads the strip as "a calendar window of `days + 2` days" (history-actions.ts:134), then
// readDailyStats slices it to `days` cards. On a history with a play every day the answer is
// exactly `days` cards past the 14-card floor. keepOlderCards (lib/day-strip.ts) refills a short
// answer from the held strip, so lane 8575's width test passes even when the refresh reads fewer
// days than it is asked for; this pins the answer itself. Mutants it separates from HEAD:
// `Math.min(days, 100000)` → `Math.min(days, 28)` and → `Math.min(days - 1, 100000)` (:214).
// Real history-actions and db.ts over the throwaway local store (tests/setup.ts); the gate and
// Spotify are stand-ins and freeze mode keeps the harvest off, as lane 8575's test does.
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

const { refreshHistoryAction } = await import("@/app/(app)/history-actions");
const { setBudgetMode } = await import("@/lib/db");
const { ownerStore } = await import("./owner-store");

const DAY = 86_400_000;
const rec = (i: number, playedAt: string) => ({
  trackId: `t${i}`, name: `Song ${i}`, artist: "Artist", uri: `spotify:track:t${i}`, album: null, albumImage: null,
  durationMs: 60_000, playedAt, contextType: null, contextUri: null,
});
// Noon UTC on day `k` before today: the same local calendar day for any offset within ±11 h.
const noonDaysAgo = (k: number) => {
  const d = new Date(Date.now() - k * DAY);
  d.setUTCHours(12, 0, 0, 0);
  return d.toISOString();
};

// The control case's 14 cards come from the 45 plays the first case stores, so the cases keep file order (70869-1).
describe("70804: the refresh answers `days` cards on a history with a play every day", { shuffle: false }, () => {
  // Since lane 71754 (71738 row 3) the refresh reads its strip at REFRESH_STRIP_DAYS whatever width
  // the client sends, and den-home keeps the held cards older than the answer (keepOlderCards), so a
  // wide strip keeps its width without the refresh re-reading every play (lane 71758).
  it("30 cards asked, 14 answered; 20 asked, 14 answered (a play on each of the last 45 days)", async () => {
    await setBudgetMode("freeze");
    const plays = Array.from({ length: 45 }, (_, j) => rec(j, noonDaysAgo(1 + j)));
    expect(await ownerStore().recordPlays(plays)).toBe(45);
    const r30 = await refreshHistoryAction(null, 30, null);
    expect(r30.ok).toBe(true);
    expect(r30.daily.length).toBe(14);
    const r20 = await refreshHistoryAction(null, 20, null);
    expect(r20.daily.length).toBe(14);
  });

  it("control: under the floor the answer is the 14-card strip", async () => {
    const r = await refreshHistoryAction(null, 5, null);
    expect(r.daily.length).toBe(14);
  });
});
