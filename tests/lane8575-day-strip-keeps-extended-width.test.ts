// Lane 8575, finding 7919-1 (from lane 7919's audit): the day strip lost the cards "Show more days" and
// "See all" added on the next refresh (every 120 s, per song change, on visibility). den-home's
// extendDays keeps the first N CARDS of the full daily set, the refresh asks refreshHistoryAction for
// `daily.length` days, but getDailyStats reads that as a CALENDAR window (readDailyStats:
// `cutoff = now - (days + 2) days`, then `.slice(0, days)`), so with any day that had no plays the
// answer holds fewer cards than were shown, and den-home replaced the strip with it.
// The fix keeps the cards den-home holds that are older than the answer's oldest card
// (keepOlderCards, src/lib/day-strip.ts): those are older than today-2, frozen days, so the copy
// costs no store read (REPORT.md has the read-cost arithmetic against reading the full set).
//
// Real history-actions and db.ts over the throwaway local store (tests/setup.ts); the gate and the
// Spotify client are stand-ins and freeze mode keeps the harvest off, as lane 7919's red test and
// lane 8057's refresh tests do.
import fs from "node:fs";
import path from "node:path";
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
// Noon UTC on day `k` before today: the same local calendar day for any offset within ±11 h.
const noonDaysAgo = (k: number) => {
  const d = new Date(Date.now() - k * DAY);
  d.setUTCHours(12, 0, 0, 0);
  return d.toISOString();
};
const days = (s: { day: string }[]) => s.map((d) => d.day);

/** den-home's refresh after the fix: the answer, then the held cards older than its oldest. */
async function refreshStrip(shown: Awaited<ReturnType<typeof dailyStatsAction>>) {
  const r = await refreshHistoryAction(null, shown.length, null);
  expect(r.ok).toBe(true);
  return keepOlderCards(r.daily, shown);
}

describe("7919-1: a refresh keeps the day strip at the width it was extended to", { shuffle: false }, () => {
  it("setup: a play every second day, 2..60 days ago (30 days with plays, 29 without)", async () => {
    await setBudgetMode("freeze");
    const plays = Array.from({ length: 30 }, (_, j) => rec(j, noonDaysAgo(2 + 2 * j)));
    expect(await ownerStore().recordPlays(plays)).toBe(30);
    expect((await dailyStatsAction(100000)).length).toBe(30);
  });

  it("control: the strip at its default width (the home payload's 14 days) stays as it was", async () => {
    // The first paint's strip is readDailyStats(HOME_DAILY_DAYS = 14), the same calendar window
    // the refresh reads, so here the answer already matches and nothing older is held.
    // Production's dailyStatsAction answers only the full width (DAILY_STATS_DAYS); the first paint's 14 days
    // are the store's read Home makes (page.tsx getDailyStats(tz, 14)), tz 0 here as no cookie is set (lane 71710).
    const shown = await ownerStore().getDailyStats(0, 14);
    expect(shown.length).toBeGreaterThan(0);
    expect(shown.length).toBeLessThan(14);
    expect(days(await refreshStrip(shown))).toEqual(days(shown));
  });

  it("'Show more days': 28 cards stay 28 after a refresh", async () => {
    // extendDays: the full set once, then the first `days` cards of it (desktop rung 1 = 28).
    const shown = (await dailyStatsAction(100000)).slice(0, 28);
    expect(shown.length).toBe(28);
    // The server's answer alone is the calendar window, shorter than the strip (the finding).
    const r = await refreshHistoryAction(null, shown.length, null);
    expect(r.daily.length).toBeLessThan(28);
    const after = await refreshStrip(shown);
    expect(days(after)).toEqual(days(shown));
    // A second refresh sends the kept width, not a shrunken one.
    expect(days(await refreshStrip(after))).toEqual(days(shown));
  });

  it("'See all': 30 cards stay 30 after a refresh (the chevron is gone at this rung)", async () => {
    const shown = await dailyStatsAction(100000);
    expect(shown.length).toBe(30);
    expect(days(await refreshStrip(shown))).toEqual(days(shown));
  });

  it("the answer's cards win over the held ones for every day it covers", () => {
    const held = [
      { day: "2026-12-09", plays: 1, uniqueTracks: 1, durationMs: 1 },
      { day: "2026-12-07", plays: 1, uniqueTracks: 1, durationMs: 1 },
      { day: "2026-11-01", plays: 4, uniqueTracks: 4, durationMs: 4 },
    ];
    const fresh = [
      { day: "2026-12-10", plays: 2, uniqueTracks: 2, durationMs: 2 },
      { day: "2026-12-09", plays: 3, uniqueTracks: 3, durationMs: 3 },
      { day: "2026-12-07", plays: 1, uniqueTracks: 1, durationMs: 1 },
    ];
    expect(keepOlderCards(fresh, held)).toEqual([...fresh, held[2]]);
    // An empty answer is taken as it is, as before the fix.
    expect(keepOlderCards([], held)).toEqual([]);
  });

  it("den-home's refresh sets the strip through keepOlderCards", () => {
    const src = fs.readFileSync(
      path.resolve(__dirname, "..", "src/app/(app)/home/den-home.tsx"),
      "utf8",
    );
    expect(src).toContain('import { keepOlderCards, refreshWindowStart } from "@/lib/day-strip";');
    expect(src).toMatch(/setDaily\(\(cur\) => keepOlderCards\(/);
  });
});
