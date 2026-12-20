// Lane 70162 (hand mutants over src/app/api/): /api/cron/daily stamps `daily_at` once every chore
// has run, and the hourly health check turns red when that stamp is over 26 hours old
// (src/lib/health.ts DAILY_STALE_MS). The route must hold its reply until the stamp has landed: a
// serverless function may be frozen once it has answered, so a stamp still in flight then is a
// stamp that may never land. Red on mutant M29 (`void store.setHealthMark("daily_at", ...)` at
// src/app/api/cron/daily/route.ts:79): the reply arrives before the write. The chores and the
// store are stubbed the way tests/cron-routes.test.ts stubs them.
import { beforeEach, describe, expect, it, vi } from "vitest";

const spy = vi.hoisted(() => {
  process.env.CRON_SECRET = "s3cret";
  return { marks: [] as string[], markDelayMs: 20 };
});

const ok = async () => undefined;
// Lane 71710 (converge/final): production stamps app_meta.daily_at (setAppMeta) after running the
// chores for the admin's store (adminStore); the stamp is the delayed write here.
const store = { recomputeAllTimeStats: ok, rebuildHomePayload: ok, checkPlayedAtConvention: ok, setHealthMark: ok };
vi.mock("@/lib/db", () => ({
  pruneApiLog: async () => undefined,
  pruneClientMetrics: async () => undefined,
}));
// No friend: the per-user half runs for the admin alone (lane 71754's file tests friends).
vi.mock("@/lib/identity-read", () => ({ adminStore: async () => store, friendStores: async () => [] }));
vi.mock("@/lib/app-db", () => ({
  getAppMeta: async () => null,
  // A store write that answers on a later turn of the event loop, as a network store does.
  setAppMeta: async (key: string) => {
    await new Promise((r) => setTimeout(r, spy.markDelayMs));
    spy.marks.push(key);
  },
  acquireAppLock: async () => "lock-owner",
  releaseAppLock: async () => {},
}));
vi.mock("@/lib/sync/tick", () => ({ DAILY_LOCK_MS: 600_000 }));
vi.mock("@/lib/daily-4a", () => ({ runPhase4aChores: async () => ({}) }));
vi.mock("@/lib/usage-check", () => ({ runUsageCheck: async () => ({ status: 200, body: { ok: true } }) }));
vi.mock("@/lib/budget/daily", () => ({ runBudgetChore: async () => undefined }));

const daily = await import("@/app/api/cron/daily/route");
const call = () =>
  daily.GET(new Request("https://lazy-boy.example/api/cron/daily", { headers: { authorization: "Bearer s3cret" } }));

describe("/api/cron/daily holds its reply until daily_at has landed (lane 70162, M29)", () => {
  beforeEach(() => {
    spy.marks.length = 0;
  });

  it("the daily_at stamp is written before the 200 is returned", async () => {
    const res = await call();
    expect({ status: res.status, marksAtReply: [...spy.marks] }).toEqual({ status: 200, marksAtReply: ["daily_failed", "daily_at"] }); // daily_failed: 71806-F4
  });

  it("control: the same run answers every chore's outcome", async () => {
    const res = await call();
    const body = await res.json();
    // Eight since lane 71750 row 8 added recordPlayerDay.
    expect(Object.keys(body.chores)).toHaveLength(9); // 71765 F5 adds rekeyTokens
  });
});
