// Lane 71529, finding 70942-1 (from lane 70942's seeded simulation, seed 70942 shrunk). budget.ts said
// "between ROOM and ECONOMY_ABOVE a dimension keeps what it was", but nextMode answers economy for a
// dimension that was in freeze, so a freeze whose projection falls into (50%, 60%] steps down to
// economy. Lane 71590 decided (DECIDED.md Q39) to keep the code and fix the comment: in the band a
// normal dimension stays normal and an economy or freeze one is economy. Lane 70942's fixed-seed
// cases, flipped to economy, pin that reading.
import { describe, expect, it } from "vitest";
import { budgetReport, nextMode } from "@/lib/budget/budget";

describe("70942-1: between ROOM and ECONOMY_ABOVE a freeze steps down to economy", () => {
  it("seed 70942, shrunk: 200,000 invocations by 2024-02-13 00:00 UTC, no record, stored mode freeze", () => {
    const now = Date.UTC(2024, 1, 13); // 12 of 29 days: (200,000 x 29/12 + 50,000) / 1,000,000 = 0.5333
    const r = budgetReport({ meter: { cpuUs: 0, invocations: 200_000, bytes: 0 }, turso: null }, {}, "freeze", now);
    const inv = r.dims.find((d) => d.dimension === "vercel_invocations")!;
    expect(inv.fraction).toBeGreaterThan(0.5);
    expect(inv.fraction).toBeLessThan(0.6);
    expect(inv.mode).toBe("economy");
  });

  it("seed 70942, P3: nextMode('freeze', 0.500000493979367)", () => {
    expect(nextMode("freeze", 0.500000493979367)).toBe("economy");
  });
});
