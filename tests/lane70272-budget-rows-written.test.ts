// Lane 70272 (finding 70158-4, ported from lane 70158's B8 pin): a Turso dimension the platform
// body leaves out is unmeasured and keeps the mode it had (budgetReport's doc: "an outage of the
// meter or of Turso's API never lifts a freeze"); it is not read as zero rows written.
// fetchOrgUsage (usage-check.ts) requires a finite rows_read and nothing else, so a body without
// rows_written reaches budgetReport today. Red on B8 (`n(turso.rows_written)` as
// `Number(turso.rows_written) || 0`); the control stays green on it. Pure: no store, no fetch.
import { describe, expect, it } from "vitest";
import { budgetReport } from "@/lib/budget/budget";

const mid = Date.parse("2026-04-16T00:00:00Z");

describe("a Turso dimension the body leaves out keeps its mode", () => {
  it("B8: rows_written missing from Turso's usage keeps its freeze", () => {
    const r = budgetReport({ meter: null, turso: { rows_read: 1 } }, { turso_rows_written: "freeze" }, "normal", mid);
    const w = r.dims.find((d) => d.dimension === "turso_rows_written")!;
    expect(w).toMatchObject({ used: null, projected: null, fraction: null, mode: "freeze" });
    expect(r.mode).toBe("freeze");
  });

  it("control: a measured rows_written far under the line lifts its freeze", () => {
    const r = budgetReport(
      { meter: null, turso: { rows_read: 1, rows_written: 1 } },
      { turso_rows_written: "freeze" },
      "normal",
      mid,
    );
    const w = r.dims.find((d) => d.dimension === "turso_rows_written")!;
    expect(w).toMatchObject({ used: 1, mode: "normal" });
    expect(r.mode).toBe("normal");
  });
});
