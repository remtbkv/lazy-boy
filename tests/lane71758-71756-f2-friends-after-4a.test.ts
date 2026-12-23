// Lane 71758 (continued by 71830), lane 71756 finding 2 (Rem, 5:50 AM): the friends' per-user daily
// chores (heal and full payload rebuild for each, lane 71754 row 9) ran before Phase 4a's chores.
// The tick starts the daily chores in after() under /api/cron/sync's 60-s maxDuration, and Phase
// 4a's deletions chore can wait LEASE_WINDOW_MS + 2 s (52 s) before a deletion's last step, so
// friends' rebuilds ahead of it could push 4a, and the daily stamp, past the function's end.
// Order now: the admin's chores, Phase 4a's, then the friends'. Outcomes keep their keys.
import { beforeEach, describe, expect, it, vi } from "vitest";

const spy = vi.hoisted(() => ({ order: [] as string[] }));
const ok = async () => undefined;
const admin = {
  uid: "aaaaaaaaaaaa",
  recomputeAllTimeStats: async () => void spy.order.push("admin heal"),
  rebuildHomePayload: ok,
  checkPlayedAtConvention: ok,
  setHealthMark: ok,
};
const friend = {
  uid: "ffffffffffff",
  recomputeAllTimeStats: async () => void spy.order.push("friend heal"),
  rebuildHomePayload: async () => void spy.order.push("friend rebuild"),
};
vi.mock("@/lib/db", () => ({
  pruneApiLog: async () => undefined,
  pruneClientMetrics: async () => undefined,
  readApiLogWindow: async () => [],
}));
vi.mock("@/lib/identity-read", () => ({
  adminStore: async () => admin,
  friendStores: async () => {
    spy.order.push("friends read");
    return [admin, friend];
  },
}));
vi.mock("@/lib/app-db", () => ({
  getAppMeta: async () => null,
  setAppMeta: async (key: string) => void spy.order.push(`set ${key}`),
  recordAppEvent: async () => {},
}));
vi.mock("@/lib/daily-4a", () => ({
  runPhase4aChores: async () => {
    spy.order.push("phase 4a");
    return { deletions: "0 done", sweeps: "ok" };
  },
}));
vi.mock("@/lib/usage-check", () => ({ runUsageCheck: async () => ({ status: 200, body: { ok: true } }) }));
vi.mock("@/lib/budget/daily", () => ({ runBudgetChore: async () => undefined }));
vi.mock("@/lib/token-rekey", () => ({ rekeyTokens: async () => "ok" }));

const { runDailyChores } = await import("@/lib/daily-chores");

describe("71756 F2: the friends' daily chores run after Phase 4a's", () => {
  beforeEach(() => {
    spy.order.length = 0;
  });

  it("admin's chores, then Phase 4a, then each friend's, then daily_failed", async () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const out = await runDailyChores(admin as any);
    console.log(`71756-2 order=${JSON.stringify(spy.order)}`);
    expect(spy.order).toEqual(["admin heal", "set player_day", "phase 4a", "friends read", "friend heal", "friend rebuild", "set daily_failed"]);
    expect(out.friends).toBe("1 ok, 0 failed");
    expect(out.deletions).toBe("0 done");
    expect(Object.keys(out).slice(-3), "the outcomes keep their order: the admin's, friends, then 4a's").toEqual(["friends", "deletions", "sweeps"]);
  });
});
