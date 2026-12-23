// Lane 70270, findings 70158-1 and 70158-5 (ported from lane 70158's hand-mutant pins). After the
// pace verdict, runUsageCheck (src/lib/usage-check.ts) reconciles yesterday: fetchPlatformDayUsage
// reads the database's day usage from Turso's windowed endpoint, and the reconciliation writes what
// /usage shows for that day: `_platform_error` when the day is unreadable, else `_platform_total`
// and `_residual`, and a residual alarm answers 500. Each case names the one-line mutant it fails
// on, which the rest of the suite let pass. The last case is the control and holds on all of them.
//
// Turso's platform API is a stubbed fetch; the ledger is a recorded mock. No store, no network.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const led = vi.hoisted(() => ({ sets: [] as [string, string, number][], modeled: 0 as number }));
vi.mock("server-only", () => ({}));
vi.mock("@/lib/after-response", () => ({ afterResponse: () => {} }));
vi.mock("@/lib/db", () => ({
  ledgerAdd: async () => {},
  ledgerSet: async (day: string, reader: string, rows: number) => {
    led.sets.push([day, reader, rows]);
  },
  ledgerDayModeledTotal: async () => led.modeled,
}));

const { runUsageCheck } = await import("@/lib/usage-check");

// The org's month-to-date usage stays far under the pace line (1 row read), so a 500 can only
// come from the reconciliation. `day` is the database's day-usage answer.
type Day = { status?: number; body?: unknown };
const urls: string[] = [];
function turso(day: Day) {
  vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
    const u = String(input);
    urls.push(u);
    if (u.includes("/databases/")) return Response.json(day.body ?? {}, { status: day.status ?? 200 });
    return Response.json({ organization: { usage: { rows_read: 1 } } });
  });
}
const UNAVAILABLE = { day: "2026-12-09", error: "platform day usage unavailable" };

beforeEach(() => {
  process.env.TURSO_PLATFORM_TOKEN = "platform-token";
  process.env.TURSO_ORG = "org";
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(Date.parse("2026-12-10T09:00:00Z"));
  led.sets = [];
  led.modeled = 0;
  urls.length = 0;
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("70158-1: an unreadable day is recorded as _platform_error (what /usage shows today)", () => {
  it("U14: a failed day read writes _platform_error for yesterday and answers 200", async () => {
    turso({ status: 500, body: {} });
    const { status, body } = await runUsageCheck();
    expect(body.reconcile).toEqual(UNAVAILABLE);
    expect(led.sets).toEqual([["2026-12-09", "_platform_error", 0]]);
    expect(status).toBe(200);
  });

  it("U11: instances listed as {uuid, usage} with no rows_read is no reading, not a reading of 0", async () => {
    // Turso's real day body lists instances as an array of {uuid, usage} (docs/READ_QUOTA.md).
    // No figure anywhere in it must stay `_platform_error`, never a `_platform_total` of 0 with a
    // residual of minus the modeled rows. The body carries no total, so this holds for main's
    // parser and for the shape fix 5d26dda alike.
    led.modeled = 900_000;
    turso({ body: { database: { instances: [{ uuid: "i-1", usage: {} }, { uuid: "i-2", usage: {} }] } } });
    const { body } = await runUsageCheck();
    expect(body.reconcile).toEqual(UNAVAILABLE);
    expect(led.sets).toEqual([["2026-12-09", "_platform_error", 0]]);
  });
});

describe("70158-5: a read day lands its platform total and residual (latent until 5d26dda)", () => {
  it("U9: under the pace, a residual alarm alone answers 500", async () => {
    turso({ body: { database: { total: { rows_read: 10_000_000 } } } });
    const { status, body } = await runUsageCheck();
    expect(body.breached).toEqual([]);
    expect((body.reconcile as { alarm: boolean }).alarm).toBe(true);
    expect(body.ok).toBe(false);
    expect(status).toBe(500);
  });

  it("U15/U16: yesterday's whole UTC day is asked for, and its platform total and residual land in the ledger", async () => {
    led.modeled = 900_000;
    turso({ body: { database: { total: { rows_read: 1_000_000 } } } });
    await runUsageCheck();
    const dayUrl = urls.find((u) => u.includes("/databases/"))!;
    expect(new URL(dayUrl).searchParams.get("from")).toBe("2026-12-09T00:00:00Z");
    expect(new URL(dayUrl).searchParams.get("to")).toBe("2026-12-10T00:00:00Z");
    expect(led.sets).toEqual([
      ["2026-12-09", "_platform_total", 1_000_000],
      ["2026-12-09", "_residual", 100_000],
    ]);
  });

  it("U18: a refused day read is unavailable even when its body has a number", async () => {
    turso({ status: 502, body: { database: { total: { rows_read: 7 } } } });
    const { body } = await runUsageCheck();
    expect(body.reconcile).toEqual(UNAVAILABLE);
    expect(led.sets).toEqual([["2026-12-09", "_platform_error", 0]]);
  });

  it("control: a read day the model explains answers 200 with its platform rows and no alarm", async () => {
    led.modeled = 1_000_000;
    turso({ body: { database: { total: { rows_read: 1_000_000 } } } });
    const { status, body } = await runUsageCheck();
    expect(body.reconcile).toMatchObject({ day: "2026-12-09", platformRows: 1_000_000, residual: 0, alarm: false });
    expect(body.ok).toBe(true);
    expect(status).toBe(200);
  });
});
