// Lane 70178 (hand mutants over history-actions.ts): what the day, window and cap arguments of
// Home's history reads decide, held as known answers. No existing test told these apart:
//  - refreshHistoryAction("latest") lands on the NEWEST day of the strip it just read (daily[0]),
//    and its rows are that local day's plays, bucketed in the browser's offset (tzoffset cookie);
//  - refreshHistoryAction("all") answers the all-time list (day "all");
//  - the refresh reads at least a 14-card strip whatever `days` the client sends;
//  - dayTracksAction buckets the asked day in the browser's offset;
//  - dailyStatsAction reads past 14 days when asked; allTimePlaysAction carries up to 300 songs.
// Real history-actions and db.ts over the throwaway local store (tests/setup.ts); the gate, the
// tz cookie and the Spotify client are stand-ins, freeze mode keeps the harvest off.
import { describe, expect, it, vi } from "vitest";

vi.mock("next/server", () => ({ after: () => {} }));
vi.mock("next/navigation", () => ({ unstable_rethrow: () => {} }));
// UTC-5 (Eastern standard time): the browser's offset as TimezoneCookie writes it.
vi.mock("next/headers", () => ({
  cookies: async () => ({ get: (k: string) => (k === "tzoffset" ? { value: "-300" } : undefined) }),
}));
vi.mock("@/lib/auth", () => ({}));
vi.mock("@/lib/require-user", async () => {
  const { ownerUid } = await import("./owner-store");
  return { requireActionUser: async () => ({ uid: ownerUid(), admin: true }) };
});
vi.mock("@/lib/session", () => ({
  getSpotify: async () => ({ recentlyPlayed: async () => [], contextName: async () => null }),
}));

const { refreshHistoryAction, dayTracksAction, dailyStatsAction, allTimePlaysAction } = await import(
  "@/app/(app)/history-actions"
);
const { setBudgetMode } = await import("@/lib/db");
const { ownerStore } = await import("./owner-store");

const DAY = 86_400_000;
const TZ = -300;
const rec = (id: string, playedAt: string) => ({
  trackId: id, name: `Song ${id}`, artist: "Artist", uri: `spotify:track:${id}`, album: null, albumImage: null,
  durationMs: 60_000, playedAt, contextType: null, contextUri: null,
});
/** The local (UTC-5) calendar day `k` days before today, as YYYY-MM-DD. */
const localDay = (k: number) => new Date(Date.now() + TZ * 60_000 - k * DAY).toISOString().slice(0, 10);
/** 23:30 local on that day, which is 04:30Z on the NEXT UTC day. */
const lateEvening = (k: number) => new Date(Date.parse(`${localDay(k)}T23:30:00.000Z`) - TZ * 60_000).toISOString();
const noon = (k: number) => new Date(Date.parse(`${localDay(k)}T12:00:00.000Z`) - TZ * 60_000).toISOString();

// Later cases read the 'latest' case's plays and freeze mode, so the cases keep file order (70793-2).
describe("70178: the day, window and cap of Home's history reads", { shuffle: false }, () => {
  it("'latest' answers the newest day's rows, bucketed in the browser's offset", async () => {
    await setBudgetMode("freeze");
    const store = ownerStore();
    // Newest play: 23:30 local two days ago (04:30Z the next UTC day). An older play five days ago.
    expect(await store.recordPlays([rec("late", lateEvening(2)), rec("old", noon(5))])).toBe(2);
    const r = await refreshHistoryAction("latest", 14, null);
    expect(r.ok).toBe(true);
    expect(r.daily[0]?.day).toBe(localDay(2));
    expect(r.day).toBe(localDay(2));
    expect(r.tracks?.map((t) => t.name)).toEqual(["Song late"]);
  });

  it("dayTracksAction buckets the asked day in the browser's offset", async () => {
    expect((await dayTracksAction(localDay(2))).map((t) => t.name)).toEqual(["Song late"]);
    expect(await dayTracksAction(localDay(1))).toEqual([]);
  });

  it("'all' answers the all-time list", async () => {
    const r = await refreshHistoryAction("all", 14, null);
    expect(r.day).toBe("all");
    expect(r.tracks?.map((t) => t.name).sort()).toEqual(["Song late", "Song old"]);
  });

  it("the refresh reads at least a 14-card strip when the client sends fewer days", async () => {
    // A play ten days ago: inside the 14-card window (read as 16 calendar days), outside 1 or 7.
    expect(await ownerStore().recordPlays([rec("ten", noon(10))])).toBe(1);
    const r = await refreshHistoryAction(null, 1, null);
    expect(r.daily.map((d) => d.day)).toContain(localDay(10));
  });

  it("dailyStatsAction reads past 14 days when the strip asks for more", async () => {
    expect(await ownerStore().recordPlays([rec("far", noon(150))])).toBe(1);
    // Lane 71710: production serves only the width Home sends (DAILY_STATS_DAYS, PLAN §6.6).
    const { DAILY_STATS_DAYS } = await import("@/lib/history-days");
    const all = await dailyStatsAction(DAILY_STATS_DAYS);
    expect(all.map((d) => d.day)).toContain(localDay(150));
  });

  it("allTimePlaysAction carries 300 songs", async () => {
    const start = Date.now() - 400 * DAY;
    const many = Array.from({ length: 301 }, (_, i) => rec(`m${i}`, new Date(start + i * 3_600_000).toISOString()));
    expect(await ownerStore().recordPlays(many)).toBe(301);
    expect((await allTimePlaysAction()).length).toBe(300);
  });

  // Lane 70842, finding 70791-3: the refresh's own all-time read (history-actions.ts:226) holds
  // the same 300-song cap as allTimePlaysAction; at 299 every other case here still passed.
  it("refreshHistoryAction('all') carries 300 songs", async () => {
    const start = Date.now() - 500 * DAY;
    const many = Array.from({ length: 301 }, (_, i) => rec(`r${i}`, new Date(start + i * 3_600_000).toISOString()));
    expect(await ownerStore().recordPlays(many)).toBe(301);
    expect((await refreshHistoryAction("all", 14, null)).tracks?.length).toBe(300);
  });
});
