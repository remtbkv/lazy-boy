// Lane 8591, finding 70117-3 (ported from lane 70117's lane70117-quota-window-truncated.test.ts).
// getRecentlyPlayedQuotaWindows (src/lib/db.ts) buckets api_log rows into reset-to-reset quota days
// anchored at 14:51 UTC, but read `ts > Date.now() - API_LOG_TTL_MS`, an instant inside a quota day.
// The oldest window /usage listed was then a partial day: its calls, and on a ban day its "banned at
// N calls" (callsBeforeBan, the measured budget the page compares every later ban against), counted
// only the calls after that instant. The fix leaves that partial day out: the read starts at the
// first quota-day start at or after the cutoff, which no prune has reached.
//
// Real db.ts and logSpotifyRequest on the throwaway SQLite file from tests/setup.ts; only Date is
// faked, to stamp the rows.
import { afterEach, describe, expect, it, vi } from "vitest";
import { getRecentlyPlayedQuotaWindows, logSpotifyRequest } from "@/lib/db";

const RP = "/me/player/recently-played?limit=50";
// /usage opens at 20:00 UTC on Dec 10: the 30-day cutoff is Nov 10 20:00 UTC, inside the quota day
// Nov 10 14:51 -> Nov 11 14:51. The first whole day inside the retention starts Nov 11 14:51.
const NOW = "2026-12-10T20:00:00Z";
const PARTIAL_DAY = Date.parse("2026-11-10T14:51:00Z");
const FIRST_WHOLE_DAY = Date.parse("2026-11-11T14:51:00Z");

async function callAt(iso: string, status = 200, retryAfter: number | null = null) {
  vi.setSystemTime(Date.parse(iso));
  await logSpotifyRequest({ method: "GET", path: RP, status, retryAfter, source: "cron-sync" });
}

afterEach(() => {
  vi.useRealTimers();
});

describe("70117-3: /usage lists only whole quota days", () => {
  it("the day the cutoff falls inside is left out, not shown with only its later calls", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    // Nov 10 quota day: 10 calls in its afternoon, 3 in the evening, 2 after midnight, then the 429
    // the next morning. 15 calls were spent before the wall; 6 of the 16 fall after the cutoff.
    for (let h = 15; h < 20; h++) {
      await callAt(`2026-11-10T${h}:00:00Z`);
      await callAt(`2026-11-10T${h}:30:00Z`);
    }
    for (let h = 21; h < 24; h++) await callAt(`2026-11-10T${h}:10:00Z`);
    await callAt("2026-11-11T01:00:00Z");
    await callAt("2026-11-11T02:00:00Z");
    await callAt("2026-11-11T10:00:00Z", 429, 3600);

    vi.setSystemTime(Date.parse(NOW));
    const windows = await getRecentlyPlayedQuotaWindows();
    const partial = windows.find((w) => w.windowStart === PARTIAL_DAY);
    expect(partial && { calls: partial.calls, callsBeforeBan: partial.callsBeforeBan }).toBeUndefined();
    expect(windows.every((w) => w.windowStart >= Date.parse(NOW) - 30 * 24 * 3600_000)).toBe(true);
  });

  it("control: the first whole day keeps every call from its reset on, the one stamped at the reset included", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    // Nov 11 quota day: a call at the reset minute itself, 8 more, then the 429. 9 before the wall.
    await callAt("2026-11-11T14:51:00Z");
    for (let h = 15; h < 23; h++) await callAt(`2026-11-11T${h}:05:00Z`);
    await callAt("2026-11-12T03:00:00Z", 429, 600);
    await callAt("2026-11-12T03:01:00Z", 429, 600);

    vi.setSystemTime(Date.parse(NOW));
    const windows = await getRecentlyPlayedQuotaWindows();
    const day = windows.find((w) => w.windowStart === FIRST_WHOLE_DAY);
    expect(day && { calls: day.calls, rateLimited: day.rateLimited, callsBeforeBan: day.callsBeforeBan }).toEqual({
      calls: 11,
      rateLimited: 2,
      callsBeforeBan: 9,
    });
  });
});
