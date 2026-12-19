// Lane 70415: pins for src/lib/db.ts's telemetry sections (the Spotify request log, the
// recently-played quota windows, the isolation count and client_metrics prune, the read-cost
// ledger, the CPU meter and the budget-day record). Each case states the documented rule with
// rows stamped at known times, so a flipped boundary, a changed age or a dropped upsert term
// in db.ts reads a different number. Real db.ts on the throwaway SQLite file from
// tests/setup.ts (telemetry shares it); only Date is faked.
// Lane 70625, finding 70608-2: this file holds the 9 isolation-count, client_metrics prune,
// ledger, meter and budget-record cases. The request-log and quota-window cases are in
// tests/lane70415-request-log-quota.test.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  isolationEventsAfter,
  ledgerAdd,
  ledgerDayModeledTotal,
  ledgerSet,
  meterFlush,
  pruneClientMetrics,
  readBudgetDay,
  readLedger,
  readMeter,
  recordBudgetDay,
} from "@/lib/db";
import { rawClient, resetStore } from "./adversarial/helpers";

const H = 3_600_000;
const D = 24 * H;
const NOW = Date.parse("2026-12-11T20:00:00Z");

beforeEach(async () => {
  await resetStore();
  vi.useFakeTimers({ toFake: ["Date"] });
});

afterEach(() => {
  vi.useRealTimers();
});

describe("70415 isolation events and the client_metrics prune", () => {
  async function metric(ts: string, event: string) {
    const c = await rawClient();
    await c.execute({ sql: "INSERT INTO client_metrics (ts, session, page, event) VALUES (?, 's', '/', ?)", args: [ts, event] });
  }

  it("counts isolation events after the last seen one, that one excluded, and no other event", async () => {
    await metric("2026-12-11T10:00:00.000Z", "isolation");
    await metric("2026-12-11T11:00:00.000Z", "server-error");
    expect(await isolationEventsAfter("2026-12-11T10:00:00.000Z")).toEqual({ count: 0, newest: null, lastId: null });
    expect(await isolationEventsAfter(null)).toEqual({ count: 1, newest: "2026-12-11T10:00:00.000Z", lastId: expect.any(Number) });
  });

  it("the prune keeps 30 days of client_metrics: 8 days old stays, 31 days old goes", async () => {
    vi.setSystemTime(NOW);
    await metric(new Date(NOW - 31 * D).toISOString(), "lcp");
    await metric(new Date(NOW - 8 * D).toISOString(), "lcp");
    await pruneClientMetrics();
    const c = await rawClient();
    const res = await c.execute("SELECT ts FROM client_metrics");
    expect(res.rows.map((r) => String(r.ts))).toEqual([new Date(NOW - 8 * D).toISOString()]);
  });
});

describe("70415 read-cost ledger", () => {
  it("ledgerAdd files under the UTC day, adds calls and rows, and writes a NaN cost as 0", async () => {
    // 02:00 UTC on Dec 12 is still Dec 11 in New York: the bucket is the UTC day.
    const at = Date.parse("2026-12-12T02:00:00Z");
    vi.setSystemTime(at);
    await ledgerAdd("day_strip", 10);
    await ledgerAdd("day_strip", 5.4);
    await ledgerAdd("day_plays", Number.NaN);
    expect(await readLedger(1)).toEqual([
      { day: "2026-12-12", reader: "day_plays", calls: 1, modeledRows: 0 },
      { day: "2026-12-12", reader: "day_strip", calls: 2, modeledRows: 15 },
    ]);
  });

  it("ledgerSet replaces the day's figure on a re-run, a negative residual included, and counts the run", async () => {
    vi.setSystemTime(NOW);
    await ledgerSet("2026-12-10", "_residual", -300);
    await ledgerSet("2026-12-10", "_residual", -120);
    const rows = await readLedger(3);
    expect(rows).toEqual([{ day: "2026-12-10", reader: "_residual", calls: 2, modeledRows: -120 }]);
  });

  it("readLedger(2) is today and yesterday, newest first; the day before is left out", async () => {
    vi.setSystemTime(NOW);
    await ledgerSet("2026-12-09", "day_strip", 1);
    await ledgerSet("2026-12-10", "day_strip", 2);
    await ledgerSet("2026-12-11", "day_strip", 3);
    expect((await readLedger(2)).map((r) => r.day)).toEqual(["2026-12-11", "2026-12-10"]);
  });

  it("the modeled day total sums that day's real readers only", async () => {
    vi.setSystemTime(NOW);
    await ledgerSet("2026-12-10", "day_strip", 100);
    await ledgerSet("2026-12-10", "day_plays", 50);
    await ledgerSet("2026-12-10", "_platform_total", 400);
    await ledgerSet("2026-12-10", "_residual", 250);
    await ledgerSet("2026-12-11", "day_strip", 70);
    expect(await ledgerDayModeledTotal("2026-12-10")).toBe(150);
  });

  it("a failed ledger insert never rejects into its caller", async () => {
    vi.setSystemTime(NOW);
    await ledgerAdd("day_strip", 1); // the telemetry open has run
    const c = await rawClient();
    await c.execute("ALTER TABLE usage_ledger RENAME TO usage_ledger_70415");
    try {
      await expect(ledgerAdd("day_strip", 1)).resolves.toBeUndefined();
      await expect(ledgerSet("2026-12-10", "_residual", 1)).resolves.toBeUndefined();
    } finally {
      await c.execute("ALTER TABLE usage_ledger_70415 RENAME TO usage_ledger");
    }
  });
});

describe("70415 CPU meter and the budget record", () => {
  const sample = (day: string, route: string, n: number) => ({
    day,
    route,
    uid: "-",
    invocations: n,
    cpuUs: 1000 * n,
    wallMs: 7 * n,
    bytes: 100 * n,
  });

  it("a second flush adds to the first; readMeter counts the from-day itself and names the newest write", async () => {
    vi.setSystemTime(NOW - 2 * H);
    await meterFlush([sample("2026-12-11", "/api/a", 1), sample("2026-12-10", "/api/b", 4)]);
    vi.setSystemTime(NOW - H);
    await meterFlush([sample("2026-12-11", "/api/a", 2)]);
    vi.setSystemTime(NOW);
    expect(await readMeter("2026-12-11")).toEqual({ cpuUs: 3000, invocations: 3, bytes: 300, lastAt: NOW - H });
  });

  it("a second record for the same day replaces the first; the read is the latest day's", async () => {
    const row = (day: string, used: number, projected: number, at: number) => ({
      day,
      dimension: "vercel_cpu",
      used,
      projected,
      limit: 1000,
      mode: "normal",
      at,
    });
    await recordBudgetDay([row("2026-12-10", 1, 2, 1)]);
    await recordBudgetDay([row("2026-12-11", 10, 30, 2)]);
    await recordBudgetDay([row("2026-12-11", 12, 31, 3)]);
    expect(await readBudgetDay()).toEqual([row("2026-12-11", 12, 31, 3)]);
  });
});
