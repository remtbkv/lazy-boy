// Lane 8025, finding 8025-2: before 8025-2's fix the usage check's pace line counted the current
// UTC day as wholly elapsed (monthFrac was getUTCDate() / daysInMonth; since the fix monthFrac
// is the elapsed-time share, usage-check.ts:191, and getUTCDate() / daysInMonth survives only
// as storageFrac, :197), where its own comment (:44) says "the elapsed fraction of the month".
// The daily chores run it at 09:00 UTC, so on the 1st the line sat at 1.5 x 1/31 (4.8%) where
// 1.5 x 9h/744h is 1.8%.
// The store, the ledger and Turso's API are stubbed: no network, no store.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("@/lib/after-response", () => ({ afterResponse: () => {} }));
vi.mock("@/lib/db", () => ({
  ledgerAdd: async () => {},
  ledgerSet: async () => {},
  ledgerDayModeledTotal: async () => 0,
}));

const { runUsageCheck } = await import("@/lib/usage-check");

function tursoOrgUsage(rowsRead: number) {
  vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
    const u = String(input);
    if (u.includes("/databases/")) return new Response("{}", { status: 500 }); // reconciliation: recorded, not alarmed
    return Response.json({ organization: { usage: { rows_read: rowsRead } } });
  });
}

beforeEach(() => {
  process.env.TURSO_PLATFORM_TOKEN = "platform-token";
  process.env.TURSO_ORG = "org";
  vi.useFakeTimers({ toFake: ["Date"] });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("8025-2: the pace line is the elapsed fraction of the month", () => {
  it("Dec 1, 09:00 UTC: 15M rows read (3%) is 1.5x past 9 of 744 hours, a breach", async () => {
    vi.setSystemTime(Date.parse("2026-12-01T09:00:00Z"));
    tursoOrgUsage(15_000_000);
    const { body } = await runUsageCheck();
    // elapsed = 9 / 744 = 0.0121; the line 1.5 x that = 0.0181 < 0.03
    expect(body.monthFrac).toBeCloseTo(9 / 744, 3);
    expect(body.breached).toContain("rows_read");
  });

  it("Feb 28, 00:30 UTC (a 28-day month's last day): the line is not yet 1.5 x the whole month", async () => {
    vi.setSystemTime(Date.parse("2027-02-28T00:30:00Z"));
    tursoOrgUsage(0);
    const { body } = await runUsageCheck();
    // 27 days and 30 minutes of 28 days
    expect(body.monthFrac).toBeCloseTo((27 * 24 + 0.5) / (28 * 24), 3);
  });

  it("00:00 on the 1st: counters just reset to 0 are not a breach (the line is floored at an hour)", async () => {
    vi.setSystemTime(Date.parse("2026-12-01T00:00:00Z"));
    tursoOrgUsage(0);
    const { body } = await runUsageCheck();
    expect(body.breached).toEqual([]);
  });

  // Lane 8075: storage_bytes is a level that does not reset on the 1st, so the elapsed line
  // would read 3% of 5 GiB stored as a breach at 09:00 on the 1st. It keeps the whole-day line
  // until Rem rules whether storage should be paced at all. Expected to fail until then.
  it.fails("OPEN QUESTION for Rem (should storage_bytes be paced at all?): storage on the elapsed line", async () => {
    vi.setSystemTime(Date.parse("2026-12-01T09:00:00Z"));
    vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
      if (String(input).includes("/databases/")) return new Response("{}", { status: 500 });
      return Response.json({ organization: { usage: { rows_read: 0, storage_bytes: 0.03 * 5 * 1024 ** 3 } } });
    });
    const { body } = await runUsageCheck();
    expect(body.breached).toContain("storage_bytes");
  });
});
