// Lane 71807, finding 71806-F4: a daily chore that failed every day was silent. Each failure became
// a string in a reply Vercel's cron discards, and the caller stamped `daily_at` anyway, which is
// all the health check read. runDailyChores now records the failed chores' names in
// `app_meta.daily_failed` (empty when none) on every run, whichever caller ran it, and the health
// check answers `chore` while it names any. The cron-job.org watchdog counts as failed when a job
// check errs, or when it skipped in production (its two variables unset: a health job cron-job.org
// disabled would then stay off, cronjob-jobs.ts:2-3).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getAppMeta, readHealth } from "@/lib/app-db";
import { healthVerdict, isolationCount } from "@/lib/health";
import { freshAppDb } from "./harness";

const ok = async () => {};
const chores = vi.hoisted(() => ({ budget: async (): Promise<unknown> => "normal", jobs: '"skipped"' }));
vi.mock("@/lib/db", async (orig) => ({ ...(await orig<typeof import("@/lib/db")>()), pruneApiLog: async () => {}, pruneClientMetrics: async () => {} }));
vi.mock("@/lib/usage-check", () => ({
  runUsageCheck: async () => ({ status: 200, body: { ok: true, breached: [] } }),
}));
vi.mock("@/lib/budget/daily", () => ({ runBudgetChore: () => chores.budget() }));
// Converge's key-rotation chore (lane 71765) has no TOKEN_KEYS here; it is not this test's chore.
vi.mock("@/lib/token-rekey", () => ({ rekeyTokens: async () => "none" }));
vi.mock("@/lib/daily-4a", () => ({
  runPhase4aChores: async () => ({ deletions: "retried none; day4 none; invites none", sweeps: "{}", cronJobs: chores.jobs }),
}));

const { runDailyChores } = await import("@/lib/daily-chores");
const store = {
  recomputeAllTimeStats: ok,
  rebuildHomePayload: ok,
  checkPlayedAtConvention: ok,
  setHealthMark: ok,
} as unknown as Parameters<typeof runDailyChores>[0];

const HOUR = 3_600_000;
let db: ReturnType<typeof freshAppDb>;
const failedMark = async () => (await db.raw().execute("SELECT value FROM app_meta WHERE key = 'daily_failed'")).rows.map((r) => r.value);

async function verdict() {
  const now = Date.now();
  const h = await readHealth(now);
  return healthVerdict({
    isolationEvents: isolationCount(h.app),
    ownerCapture: { ok: true, staleForMs: 0, reason: null },
    dailyAgeMs: HOUR,
    quotaAhead: false,
    budgetMode: "normal",
    meterAgeMs: 0,
    failedChores: h.failedChores,
    app: h.app,
  });
}

beforeEach(async () => {
  db = freshAppDb();
  await getAppMeta("schema_version");
  chores.budget = async () => "normal";
  chores.jobs = '"skipped"';
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  db.close();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("lane 71807, 71806-F4: a daily chore that fails", () => {
  it("is recorded by the run and turns the health check red (chore) until a run succeeds", async () => {
    chores.budget = async () => {
      throw new Error("budget_mode write refused");
    };
    const out = await runDailyChores(store);
    expect(out.runBudgetChore).toMatch(/^failed: /);
    expect(await failedMark()).toEqual(["runBudgetChore"]);
    expect(await verdict()).toEqual({ ok: false, reasons: ["chore"], unchecked: [] });

    // The next day's run succeeds: the mark empties and the check is green.
    chores.budget = async () => "normal";
    await runDailyChores(store);
    expect(await failedMark()).toEqual([""]);
    expect(await verdict()).toEqual({ ok: true, reasons: [], unchecked: [] });
  });

  it("the cron-job.org watchdog: skipped is a failure in production only; a job check that errs always is", async () => {
    await runDailyChores(store);
    expect(await failedMark()).toEqual([""]);
    // Production's half through the pure rule: the app database refuses a file URL there.
    const { failedChores } = await import("@/lib/daily-chores");
    expect(failedChores({ cronJobs: '"skipped"', sweeps: "{}" }, true)).toEqual(["cronJobs"]);
    expect(failedChores({ cronJobs: '"skipped"', sweeps: "{}" }, false)).toEqual([]);
    chores.jobs = JSON.stringify({ "111": "already-on", "222": "error" });
    await runDailyChores(store);
    expect(await failedMark()).toEqual(["cronJobs"]);
    chores.jobs = JSON.stringify({ "111": "already-on", "222": "enabled" });
    await runDailyChores(store);
    expect(await failedMark()).toEqual([""]);
  });
});
