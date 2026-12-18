// Lane 71482 (P2b): /api/cron/daily runs the all-time recompute as the heal, the one caller that
// records meta.alltime_drift (db.ts recomputeAllTimeStats({ heal: true })). The chores and the store
// are stubbed the way tests/lane70630-cron-daily-pins.test.ts stubs them; the drift itself is
// tested on the real store in tests/lane71482-alltime-accumulator.test.ts (5).
import { describe, expect, it, vi } from "vitest";

const spy = vi.hoisted(() => {
  process.env.CRON_SECRET = "s3cret";
  return { recompute: [] as unknown[][] };
});

const ok = async () => {};
vi.mock("@/lib/db", () => ({
  pruneApiLog: ok,
  pruneClientMetrics: ok,
  forUser: () => ({
    recomputeAllTimeStats: async (...args: unknown[]) => {
      spy.recompute.push(args);
    },
    rebuildHomePayload: ok,
    checkPlayedAtConvention: ok,
    setHealthMark: ok,
  }),
}));
vi.mock("@/lib/usage-check", () => ({
  runUsageCheck: async () => ({ status: 200, body: { ok: true, breached: [] } }),
}));
vi.mock("@/lib/budget/daily", () => ({ runBudgetChore: ok }));

const daily = await import("@/app/api/cron/daily/route");

describe("/api/cron/daily's all-time chore (lane 71482)", () => {
  it("calls recomputeAllTimeStats once, as the heal", async () => {
    const res = await daily.GET(
      new Request("https://lazy-boy.example/api/cron/daily", { headers: { authorization: "Bearer s3cret" } }),
    );
    expect(res.status).toBe(200);
    expect(spy.recompute).toEqual([[{ heal: true }]]);
  });
});
