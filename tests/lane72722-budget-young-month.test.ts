// Lane 72722 (Rem's call Q24 A, Dec 23, 2026; queue F6): the month's budget check cannot move the
// app to economy or freeze until the month has three days of data. The daily record runs at 09:00
// UTC, so on the 1st it judged the whole month from about 9 hours (x ~83 to a 31-day month) and
// could slow the app for a day on one busy evening.
import { describe, expect, it } from "vitest";
import { HARD_LIMITS, MONTH_WARMUP_MS, budgetReport } from "@/lib/budget/budget";

const at = (day: number, hour = 9) => Date.UTC(2027, 0, day, hour);
// Month-to-date use that, extrapolated, is far past every line: a tenth of each limit.
const heavy = {
  meter: { cpuUs: HARD_LIMITS.vercel_cpu_ms * 100, invocations: HARD_LIMITS.vercel_invocations / 10, bytes: HARD_LIMITS.vercel_origin_bytes / 10 },
  turso: { rows_read: HARD_LIMITS.turso_rows_read / 10, rows_written: HARD_LIMITS.turso_rows_written / 10 },
};

describe("72722 Q24: a young month cannot slow the app", () => {
  it("is three days", () => {
    expect(MONTH_WARMUP_MS).toBe(3 * 86_400_000);
  });

  it("the 1st, 2nd and 3rd at 09:00 UTC stay normal however heavy the first hours were", () => {
    for (const day of [1, 2, 3]) expect(budgetReport(heavy, {}, "normal", at(day)).mode).toBe("normal");
  });

  it("a mode carried in from last month is lifted, not kept, while the month is young", () => {
    expect(budgetReport(heavy, { turso_rows_read: "freeze" }, "freeze", at(2)).mode).toBe("normal");
  });

  it("from the 4th the same use slows it", () => {
    expect(budgetReport(heavy, {}, "normal", at(4)).mode).toBe("freeze");
  });

  it("the projections are still reported in the young month (for /usage)", () => {
    const r = budgetReport(heavy, {}, "normal", at(1));
    expect(r.dims.find((d) => d.dimension === "turso_rows_read")!.fraction).toBeGreaterThan(1);
  });
});
