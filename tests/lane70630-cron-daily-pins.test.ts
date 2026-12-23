// Lane 70630 (hand mutants over the cron routes): what /api/cron/daily promises in its own comments
// and docs/GOTCHAS.md, and no test held. Each row is green at HEAD and red on one mutant of
// src/app/api/cron/daily/route.ts:
//   D01  OWNER_UID unset answers 503 "no owner" and runs no chore (GOTCHAS.md "`OWNER_UID` unset
//        ... the daily chores ... answer 503 "no owner"");
//   D02  the all-time heal runs before the Home payload rebuild (:31-32 "the heal must reach Home:
//        the card renders the copy embedded in home_payload");
//   D04  a failed daily_at stamp still answers 200 with every chore's outcome (:13-14);
//   D05  a failed quota_pace write is the usage-check chore's failure, not "ok" (:42-43 the pace
//        verdict the health check turns red on).
// The chores and the store are stubbed the way tests/cron-routes.test.ts stubs them.
import { beforeEach, describe, expect, it, vi } from "vitest";

const spy = vi.hoisted(() => {
  process.env.CRON_SECRET = "s3cret";
  return { calls: [] as string[], marks: [] as string[], failMarks: new Set<string>() };
});

const chore = (name: string) => async () => {
  spy.calls.push(name);
};
// Lane 71710 (converge/final): production's route reads and stamps app_meta.daily_at, holds
// lock:daily and runs the chores (daily-chores.ts) for the admin's store (adminStore, null when no
// users row names an admin, the "no owner" answer); stubbed here, daily_at a mark like the rest.
const store = {
  recomputeAllTimeStats: chore("recomputeAllTimeStats"),
  rebuildHomePayload: chore("rebuildHomePayload"),
  checkPlayedAtConvention: chore("checkPlayedAtConvention"),
  setHealthMark: async (key: string) => {
    if (spy.failMarks.has(key)) throw new Error(`store unreachable writing ${key}`);
    spy.marks.push(key);
  },
};
vi.mock("@/lib/db", () => ({
  pruneApiLog: chore("pruneApiLog"),
  pruneClientMetrics: chore("pruneClientMetrics"),
}));
// No friend: the per-user half runs for the admin alone (lane 71754's file tests friends).
vi.mock("@/lib/identity-read", () => ({ adminStore: async () => (process.env.OWNER_UID ? store : null), friendStores: async () => [] }));
vi.mock("@/lib/app-db", () => ({
  getAppMeta: async () => null,
  setAppMeta: async (key: string) => {
    if (spy.failMarks.has(key)) throw new Error(`store unreachable writing ${key}`);
    spy.marks.push(key);
  },
  acquireAppLock: async () => "lock-owner",
  releaseAppLock: async () => {},
}));
vi.mock("@/lib/sync/tick", () => ({ DAILY_LOCK_MS: 600_000 }));
vi.mock("@/lib/daily-4a", () => ({ runPhase4aChores: async () => ({}) }));
vi.mock("@/lib/usage-check", () => ({
  runUsageCheck: async () => {
    spy.calls.push("runUsageCheck");
    return { status: 200, body: { ok: true, breached: [] } };
  },
}));
vi.mock("@/lib/budget/daily", () => ({ runBudgetChore: chore("runBudgetChore") }));

const daily = await import("@/app/api/cron/daily/route");
const call = () =>
  daily.GET(new Request("https://lazy-boy.example/api/cron/daily", { headers: { authorization: "Bearer s3cret" } }));

describe("/api/cron/daily, the promises no test held (lane 70630)", () => {
  beforeEach(() => {
    spy.calls.length = 0;
    spy.marks.length = 0;
    spy.failMarks.clear();
  });

  it("D01: with no owner configured it answers 503 \"no owner\" and runs no chore", async () => {
    const owner = process.env.OWNER_UID;
    delete process.env.OWNER_UID;
    try {
      const res = await call();
      expect({ status: res.status, body: await res.json(), calls: spy.calls }).toEqual({
        status: 503,
        body: { ok: false, error: "no owner" },
        calls: [],
      });
    } finally {
      process.env.OWNER_UID = owner;
    }
  });

  it("D02: the all-time heal runs before the Home payload rebuild, so the rebuilt card carries it", async () => {
    await call();
    expect(spy.calls.indexOf("recomputeAllTimeStats")).toBeGreaterThanOrEqual(0);
    expect(spy.calls.indexOf("recomputeAllTimeStats")).toBeLessThan(spy.calls.indexOf("rebuildHomePayload"));
  });

  it("D04: a daily_at stamp that fails still answers 200 with every chore's outcome", async () => {
    spy.failMarks.add("daily_at");
    const res = await call();
    expect(res.status).toBe(200);
    const body = (await res.json()) as { ok: boolean; chores: Record<string, string> };
    expect(body.ok).toBe(true);
    // Eight since lane 71750 row 8 added recordPlayerDay.
    expect(Object.keys(body.chores)).toHaveLength(9); // 71765 F5 adds rekeyTokens
  });

  it("D05: a quota_pace write that fails is the usage check's failure, not ok", async () => {
    spy.failMarks.add("quota_pace");
    const body = (await (await call()).json()) as { chores: Record<string, string> };
    expect(body.chores.runUsageCheck).toBe("failed: store unreachable writing quota_pace");
  });

  it("control: with every write landing, the usage check is ok and both marks land", async () => {
    const body = (await (await call()).json()) as { chores: Record<string, string> };
    expect(body.chores.runUsageCheck).toBe("ok");
    // Every run also records its failed chores' names, empty or not (71806-F4).
    expect(spy.marks).toEqual(["quota_pace", "daily_failed", "daily_at"]);
  });
});
