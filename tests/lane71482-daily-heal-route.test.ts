// Lane 71482 (P2b): the daily chores run the all-time recompute as the heal, the one caller that
// records meta.alltime_drift (db.ts recomputeAllTimeStats({ heal: true })). The drift itself is
// tested on the real store in tests/lane71482-alltime-accumulator.test.ts (5).
// [Lane 71600, port to mu/deploy-p4a: on this line the chores live in src/lib/daily-chores.ts,
// which both /api/cron/daily and the tick call, so the test drives runDailyChores with a stub
// store instead of main's route with a stubbed forUser.]
import { describe, expect, it, vi } from "vitest";

const ok = async () => {};
vi.mock("@/lib/db", () => ({ pruneApiLog: ok, pruneClientMetrics: ok }));
vi.mock("@/lib/usage-check", () => ({
  runUsageCheck: async () => ({ status: 200, body: { ok: true, breached: [] } }),
}));
vi.mock("@/lib/budget/daily", () => ({ runBudgetChore: ok }));
vi.mock("@/lib/daily-4a", () => ({ runPhase4aChores: async () => ({}) }));

const { runDailyChores } = await import("@/lib/daily-chores");

describe("the daily chores' all-time chore (lane 71482)", () => {
  it("calls recomputeAllTimeStats once, as the heal", async () => {
    const recompute: unknown[][] = [];
    const store = {
      recomputeAllTimeStats: async (...args: unknown[]) => {
        recompute.push(args);
      },
      rebuildHomePayload: ok,
      checkPlayedAtConvention: ok,
      setHealthMark: ok,
    } as unknown as Parameters<typeof runDailyChores>[0];
    const out = await runDailyChores(store);
    expect(out.recomputeAllTimeStats).toMatch(/^ok /);
    expect(recompute).toEqual([[{ heal: true }]]);
  });
});
