// Lane 70415: pins for src/lib/db.ts's telemetry sections (the Spotify request log, the
// recently-played quota windows, the isolation count and client_metrics prune, the read-cost
// ledger, the CPU meter and the budget-day record). Each case states the documented rule with
// rows stamped at known times, so a flipped boundary, a changed age or a dropped upsert term
// in db.ts reads a different number. Real db.ts on the throwaway SQLite file from
// tests/setup.ts (telemetry shares it); only Date is faked.
// Lane 70605, finding 70505-2: this file holds only the 7 request-log and quota-window cases.
// The rest are in tests/lane70415-ledger-meter.test.ts on lane 70502's branch
// backfill/70502-ledger-meter-prune-pins-70415-6-8, not on main at b99297fa.
// Lane 70686, finding 70642-2: that file is now on main. 1ab7253d (lane 70502) landed it and
// eb1e0865 (lane 70625) gave it its header.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  getApiLogSummary,
  getRecentlyPlayedQuotaWindows,
  getSpotifyCallBreakdown,
  logSpotifyRequest,
  pruneApiLog,
} from "@/lib/db";
import { rawClient, resetStore } from "./adversarial/helpers";

const H = 3_600_000;
const D = 24 * H;
const NOW = Date.parse("2026-12-11T20:00:00Z");
const RP = "/me/player/recently-played?limit=50";

async function apiCall(at: number, status = 200, source = "cron-sync", path = "/me/player", retryAfter: number | null = null) {
  vi.setSystemTime(at);
  await logSpotifyRequest({ method: "GET", path, status, retryAfter, source });
}

async function apiLogAges(): Promise<number[]> {
  const c = await rawClient();
  const res = await c.execute("SELECT ts FROM api_log ORDER BY ts");
  return res.rows.map((r) => Math.round((NOW - Number(r.ts)) / D));
}

beforeEach(async () => {
  await resetStore();
  vi.useFakeTimers({ toFake: ["Date"] });
});

afterEach(() => {
  vi.useRealTimers();
});

describe("70415 request log: /usage's 'last 24h by source' and the prune", () => {
  it("stores the caller's uid (backup.py keeps a user's api_log rows by it) and the path without host or query", async () => {
    vi.setSystemTime(NOW);
    await logSpotifyRequest({
      method: "GET",
      path: "https://api.spotify.com/v1/playlists/p1/items?offset=100",
      status: 200,
      retryAfter: null,
      source: "library-sync",
      uid: "ownerownerow",
    });
    const c = await rawClient();
    const res = await c.execute("SELECT path, status, retry_after, source, user_id FROM api_log");
    expect(res.rows.map((r) => ({ ...r }))).toEqual([
      { path: "/v1/playlists/p1/items", status: 200, retry_after: null, source: "library-sync", user_id: "ownerownerow" },
    ]);
  });

  it("counts a call 23 h ago and leaves out one 25 h ago", async () => {
    await apiCall(NOW - 25 * H);
    await apiCall(NOW - 23 * H);
    vi.setSystemTime(NOW);
    const rows = await getSpotifyCallBreakdown(24);
    expect(rows.map((r) => ({ source: r.source, calls: Number(r.calls) }))).toEqual([{ source: "cron-sync", calls: 1 }]);
  });

  // Lane 71643 (finding 71372-1): the case above is an hour off each side, so `ts >= ?` in place
  // of `ts > ?` passed. The edge as db.ts has it: a call exactly 24 h old is out.
  it("leaves out a call stamped exactly 24 h before the read", async () => {
    await apiCall(NOW - 24 * H);
    vi.setSystemTime(NOW);
    expect(await getSpotifyCallBreakdown(24)).toEqual([]);
  });

  it("errors are 4xx/5xx and network failures (status 0), never the 429s, which count apart", async () => {
    for (const s of [200, 204, 400, 404, 0, 500, 429]) await apiCall(NOW - H, s, "now-playing");
    vi.setSystemTime(NOW);
    const [row] = await getSpotifyCallBreakdown(24);
    expect({ calls: Number(row.calls), errors: Number(row.errors), rateLimited: Number(row.rateLimited) }).toEqual({
      calls: 7,
      errors: 4,
      rateLimited: 1,
    });
  });

  it("the prune keeps 30 days: a row 29 days old and one 8 days old stay, one 31 days old goes", async () => {
    await apiCall(NOW - 31 * D);
    await apiCall(NOW - 29 * D);
    await apiCall(NOW - 8 * D);
    vi.setSystemTime(NOW);
    await pruneApiLog();
    expect(await apiLogAges()).toEqual([29, 8]);
  });

  it("the 429 summary counts each window from its edge, the edge included, and only 429s as rate-limited", async () => {
    await apiCall(NOW - 45_000);
    await apiCall(NOW - 29_000);
    await apiCall(NOW - 4_000, 500);
    await apiCall(NOW - 1_000);
    await apiCall(NOW - 500, 429);
    vi.setSystemTime(NOW);
    const { windows } = await getApiLogSummary();
    expect(windows).toEqual([
      { seconds: 1, calls: 2, rateLimited: 1 },
      { seconds: 5, calls: 3, rateLimited: 1 },
      { seconds: 10, calls: 3, rateLimited: 1 },
      { seconds: 30, calls: 4, rateLimited: 1 },
      { seconds: 60, calls: 5, rateLimited: 1 },
    ]);
  });
});

describe("70415 quota windows: newest day first, the first 429 is the ban, bySource by calls", () => {
  it("reads two days in order with the first ban's wait and a missing Retry-After left blank", async () => {
    const dayA = Date.parse("2026-12-09T14:51:00Z");
    const dayB = Date.parse("2026-12-10T14:51:00Z");
    // Day A: 3 calls from cron, 1 from home, then a 429 with no Retry-After, then a 429 asking 600 s.
    await apiCall(dayA + H, 200, "cron-sync", RP);
    await apiCall(dayA + 2 * H, 200, "cron-sync", RP);
    await apiCall(dayA + 3 * H, 500, "home", RP);
    await apiCall(dayA + 4 * H, 200, "cron-sync", RP);
    await apiCall(dayA + 5 * H, 429, "cron-sync", RP, null);
    await apiCall(dayA + 6 * H, 429, "cron-sync", RP, 600);
    // Day B: one call, no ban.
    await apiCall(dayB + H, 200, "home", RP);
    vi.setSystemTime(NOW);
    const windows = await getRecentlyPlayedQuotaWindows();
    expect(windows.map((w) => w.windowStart)).toEqual([dayB, dayA]);
    const a = windows[1];
    expect({
      calls: a.calls,
      rateLimited: a.rateLimited,
      banTs: a.banTs,
      banRetryAfterS: a.banRetryAfterS,
      callsBeforeBan: a.callsBeforeBan,
      bySource: a.bySource,
    }).toEqual({
      calls: 6,
      rateLimited: 2,
      banTs: dayA + 5 * H,
      banRetryAfterS: null,
      callsBeforeBan: 4,
      bySource: [
        { source: "cron-sync", calls: 5 },
        { source: "home", calls: 1 },
      ],
    });
    expect(windows[0].banTs).toBeNull();
  });

  it("a call 13 h after a reset belongs to that reset's day, not the next", async () => {
    const day = Date.parse("2026-12-10T14:51:00Z");
    await apiCall(day + 13 * H, 200, "cron-sync", RP);
    vi.setSystemTime(NOW);
    const windows = await getRecentlyPlayedQuotaWindows();
    expect(windows.map((w) => [w.windowStart, w.calls])).toEqual([[day, 1]]);
  });
});
