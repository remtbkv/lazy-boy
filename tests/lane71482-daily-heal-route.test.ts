// Lane 71482 (P2b): the daily chores run the all-time recompute as the heal, the one caller that
// records meta.alltime_drift (db.ts recomputeAllTimeStats({ heal: true })). The chores' other
// dependencies are stubbed; the drift itself is tested on the real store in
// tests/lane71482-alltime-accumulator.test.ts (5).
// Lane 71710 (converge/final): production moved the chores out of /api/cron/daily into
// src/lib/daily-chores.ts (the route and the tick both run them, for the admin's store, which the
// caller passes), so this calls runDailyChores with a stub store.
import { describe, expect, it, vi } from "vitest";

const spy = vi.hoisted(() => ({ recompute: [] as unknown[][] }));

const ok = async () => {};
vi.mock("@/lib/db", () => ({ pruneApiLog: ok, pruneClientMetrics: ok }));
vi.mock("@/lib/usage-check", () => ({
  runUsageCheck: async () => ({ status: 200, body: { ok: true, breached: [] } }),
}));
vi.mock("@/lib/budget/daily", () => ({ runBudgetChore: ok }));
vi.mock("@/lib/daily-4a", () => ({ runPhase4aChores: async () => ({}) }));

const { runDailyChores } = await import("@/lib/daily-chores");

const store = {
  recomputeAllTimeStats: async (...args: unknown[]) => {
    spy.recompute.push(args);
  },
  rebuildHomePayload: ok,
  checkPlayedAtConvention: ok,
  setHealthMark: ok,
} as unknown as Parameters<typeof runDailyChores>[0];

describe("the daily chores' all-time chore (lane 71482)", () => {
  it("calls recomputeAllTimeStats once, as the heal", async () => {
    const chores = await runDailyChores(store);
    expect(chores.recomputeAllTimeStats).toMatch(/^ok /);
    expect(spy.recompute).toEqual([[{ heal: true }]]);
  });
});
