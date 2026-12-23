// Lane 71758 (continued by 71830), lane 71727 row 1: /privacy says "Errors the server runs into are
// logged by page and message, with no account's ID." The friends' daily chores (lane 71754 row 9)
// logged a failed chore as `[cron/daily] <chore> failed for <uid>`, with the error, whose text can
// hold the friend's database host (lb-u-<uid>). The line keeps the chore and the error, with the
// uid masked out.
import { beforeEach, describe, expect, it, vi } from "vitest";

const FRIEND = "ffffffffffff";
const ok = async () => undefined;
const admin = { uid: "aaaaaaaaaaaa", recomputeAllTimeStats: ok, rebuildHomePayload: ok, checkPlayedAtConvention: ok, setHealthMark: ok };
const friend = {
  uid: FRIEND,
  recomputeAllTimeStats: async () => {
    throw new Error(`HTTP 502 from https://lb-u-${FRIEND}-rem.turso.io: heal-boom`);
  },
  rebuildHomePayload: ok,
};
vi.mock("@/lib/db", () => ({
  pruneApiLog: async () => undefined,
  pruneClientMetrics: async () => undefined,
  readApiLogWindow: async () => [],
}));
vi.mock("@/lib/identity-read", () => ({ adminStore: async () => admin, friendStores: async () => [admin, friend] }));
vi.mock("@/lib/app-db", () => ({
  getAppMeta: async () => null,
  setAppMeta: async () => {},
  recordAppEvent: async () => {},
}));
vi.mock("@/lib/daily-4a", () => ({ runPhase4aChores: async () => ({}) }));
vi.mock("@/lib/usage-check", () => ({ runUsageCheck: async () => ({ status: 200, body: { ok: true } }) }));
vi.mock("@/lib/budget/daily", () => ({ runBudgetChore: async () => undefined }));
vi.mock("@/lib/token-rekey", () => ({ rekeyTokens: async () => "ok" }));

const { runDailyChores } = await import("@/lib/daily-chores");

describe("71727 row 1: a friend's failed daily chore logs no uid", () => {
  let logged: string[];
  beforeEach(() => {
    logged = [];
    vi.spyOn(console, "error").mockImplementation((...a: unknown[]) => {
      logged.push(a.map((x) => (x instanceof Error ? `${x.message}\n${x.stack ?? ""}` : String(x))).join(" "));
    });
  });

  it("the line names the chore and the error, and the friend's uid nowhere", async () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const out = await runDailyChores(admin as any);
    const lines = logged.filter((l) => l.includes("heal-boom"));
    console.log(`71727-1 daily lines=${JSON.stringify(lines)}`);
    expect(out.friends, "the friend's chore counts as failed").toBe("0 ok, 1 failed");
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("recomputeAllTimeStats");
    expect(lines[0]).toContain("lb-u-<uid>-rem.turso.io");
    expect(logged.filter((l) => l.includes(FRIEND)), "no log line names the friend").toEqual([]);
  });
});
