// Lane 70870 (hand mutants over /usage's budget section at main 3cf3996c). tests/usage-telemetry.test.ts
// fails all five reads, none, or spotifyCalls alone, so loadUsageTelemetry could set down.budget from
// another read (telemetry.ts:46 `budget: budget.status === "rejected"`) and the suite still passed.
// Kills mutant 17 (REPORT.md). The db reads are mocked with fixed rows, as usage-telemetry.test.ts does.
import { beforeEach, describe, expect, it, vi } from "vitest";

const fail = vi.hoisted(() => new Set<string>());
const dead = (name: string, value: unknown) => async () => {
  if (fail.has(name)) throw new Error("telemetry store down");
  return value;
};
vi.mock("@/lib/db", () => ({
  readLedger: dead("ledger", [{ day: "2026-10-15", reader: "day_strip", calls: 1, modeledRows: 9 }]),
  getClientLoadSpeed: dead("client", { pages: [{ page: "/home" }], opens: [], errors: [] }),
  getSpotifyCallBreakdown: dead("spotifyCalls", [{ source: "cron", calls: 3 }]),
  getRecentlyPlayedQuotaWindows: dead("quotaWindows", [{ windowStart: 1, calls: 2 }]),
  readBudgetDay: dead("budget", [{ day: "2026-10-15", dimension: "vercel_cpu_ms", mode: "normal" }]),
}));

const { loadUsageTelemetry } = await import("@/app/(app)/usage/telemetry");
const OTHERS = ["ledger", "client", "spotifyCalls", "quotaWindows"] as const;

describe("70870: down.budget follows the budget read alone", () => {
  beforeEach(() => fail.clear());

  it("only the budget read fails: budget empty and flagged, no other flag", async () => {
    fail.add("budget");
    const t = await loadUsageTelemetry(14, "aaaaaaaaaaaa");
    expect(t.budget).toEqual([]);
    expect(t.down).toEqual({ ledger: false, client: false, spotifyCalls: false, quotaWindows: false, budget: true });
  });

  for (const other of OTHERS) {
    it(`only ${other} fails: the budget keeps its row and is not flagged`, async () => {
      fail.add(other);
      const t = await loadUsageTelemetry(14, "aaaaaaaaaaaa");
      expect(t.budget).toHaveLength(1);
      expect(t.down.budget).toBe(false);
      expect(t.down[other]).toBe(true);
    });
  }
});
