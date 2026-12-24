// Lane 72729 (review of lane 72722's Q24): the young-month rule kept the app normal in days 1-3
// whatever the month had already used, so a month that spent 90% of a hard limit in its first
// two days stayed normal until the 4th's record. The rule still ignores the projection, but
// month-to-date use itself past the existing lines (ECONOMY_ABOVE, FREEZE_ABOVE of the hard
// limit) moves the mode.
import { describe, expect, it } from "vitest";
import { ECONOMY_ABOVE, FREEZE_ABOVE, HARD_LIMITS, budgetReport } from "@/lib/budget/budget";

const at = (day: number, hour = 9) => Date.UTC(2027, 0, day, hour);
// A meter and Turso reading where only Turso's rows read is `share` of its hard limit.
const reading = (share: number) => ({
  meter: { cpuUs: 0, invocations: 0, bytes: 0 },
  turso: { rows_read: HARD_LIMITS.turso_rows_read * share, rows_written: 0 },
});
const rowsRead = (r: ReturnType<typeof budgetReport>) => r.dims.find((d) => d.dimension === "turso_rows_read")!.mode;

describe("72729: a young month still answers to its real use", () => {
  it("day 2, rows read already past the freeze line of the hard limit: freeze", () => {
    const r = budgetReport(reading(FREEZE_ABOVE + 0.05), {}, "normal", at(2));
    expect({ dim: rowsRead(r), app: r.mode }).toEqual({ dim: "freeze", app: "freeze" });
  });

  it("day 3, past the economy line but not the freeze line: economy", () => {
    expect(budgetReport(reading(ECONOMY_ABOVE + 0.05), {}, "normal", at(3)).mode).toBe("economy");
  });

  it("day 1, a tenth of the limit (x ~83 projected, past every line): still normal", () => {
    const r = budgetReport(reading(0.1), {}, "normal", at(1));
    expect(r.mode).toBe("normal");
    expect(r.dims.find((d) => d.dimension === "turso_rows_read")!.fraction).toBeGreaterThan(FREEZE_ABOVE);
  });

  it("at the lines exactly, normal (the thresholds are strict, as nextMode's)", () => {
    expect(budgetReport(reading(ECONOMY_ABOVE), {}, "normal", at(2)).mode).toBe("normal");
  });

  it("a freeze carried in from last month is lifted when the real use is under the lines", () => {
    expect(budgetReport(reading(0.3), { turso_rows_read: "freeze" }, "freeze", at(2)).mode).toBe("normal");
  });
});
