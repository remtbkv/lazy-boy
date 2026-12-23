// Lane 71754 (lane 71738 row 9, lane 71740 A4): the daily chores' per-user half, P2's all-time
// heal with its drift record (and P3's segment recount in the same batch) and the Home payload
// rebuild that carries the healed totals, runs for every user the claim can lease, at the database
// their `users` row names. Before, runDailyChores ran it for the admin's store alone, so a friend's
// planted drift was never recorded or healed.
//
// Real per-user files and a real app database (user-dbs.ts); the admin is a stub store, and the
// chores that leave the process (usage check, budget, Phase 4a) are stubbed.
import { createClient } from "@libsql/client";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { forUserAt, type UserStore } from "@/lib/db";
import { mintUid, type Uid } from "@/lib/identity";
import { F1_ALLTIME, F1_PLAYS, f1Record } from "../fixtures/history-f1";
import { nameDb, useUserFiles } from "./user-dbs";

vi.mock("@/lib/db", async (orig) => ({
  ...(await orig<typeof import("@/lib/db")>()),
  pruneApiLog: async () => {},
  pruneClientMetrics: async () => {},
}));
vi.mock("@/lib/usage-check", () => ({ runUsageCheck: async () => ({ status: 200, body: { ok: true, breached: [] } }) }));
vi.mock("@/lib/budget/daily", () => ({ runBudgetChore: async () => {} }));
vi.mock("@/lib/daily-4a", () => ({ runPhase4aChores: async () => ({}) }));

const { runDailyChores } = await import("@/lib/daily-chores");

const ADMIN = mintUid("ownerownerow");
const F: Uid = mintUid("ffffffffffff");
const G: Uid = mintUid("gggggggggggg");
const H: Uid = mintUid("hhhhhhhhhhhh");
const K: Uid = mintUid("kkkkkkkkkkkk");
const R: Uid = mintUid("rrrrrrrrrrrr");
const dbOf = (u: Uid) => `lb-u-${u}`;

let dir = "";
beforeAll(() => {
  dir = useUserFiles();
});
const raw = (u: Uid) => createClient({ url: `file:${dir}/${dbOf(u)}.db`, intMode: "number" });
async function meta(u: Uid, key: string): Promise<string | null> {
  const c = raw(u);
  try {
    const r = await c.execute({ sql: "SELECT value FROM meta WHERE key = ?", args: [key] });
    return r.rows[0] ? String(r.rows[0].value) : null;
  } finally {
    c.close();
  }
}
async function exec(u: Uid, sql: string, args: (string | number)[] = []) {
  const c = raw(u);
  try {
    await c.execute({ sql, args });
  } finally {
    c.close();
  }
}

/** A friend's store holding fixture F1, its stored totals then corrupted by +1000 ms and its
 *  payload removed: what the heal and the rebuild must repair. */
async function plantDrift(u: Uid): Promise<UserStore> {
  await nameDb(u, dbOf(u));
  const s = forUserAt(u, dbOf(u));
  await s.recordPlays(F1_PLAYS.map((p) => f1Record(p.label)));
  const good = JSON.parse((await meta(u, "alltime_stats"))!) as Record<string, number>;
  expect(good.durationMs).toBe(F1_ALLTIME.durationMs);
  await exec(u, "UPDATE meta SET value = ? WHERE key = 'alltime_stats'", [JSON.stringify({ ...good, durationMs: good.durationMs + 1000 })]);
  await exec(u, "DELETE FROM meta WHERE key IN ('alltime_drift', 'home_payload', 'alltime_dirty')");
  return s;
}

const adminCalls: string[] = [];
const admin = {
  uid: ADMIN,
  recomputeAllTimeStats: async () => void adminCalls.push("recompute"),
  rebuildHomePayload: async () => void adminCalls.push("rebuild"),
  checkPlayedAtConvention: async () => {},
  setHealthMark: async () => {},
} as unknown as UserStore;

beforeEach(() => {
  adminCalls.length = 0;
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
// Each case starts with no users rows; their files stay, under uids no later case reuses.
afterEach(async () => {
  delete process.env.SIGNUPS;
  vi.restoreAllMocks();
  const app = createClient({ url: process.env.APP_DATABASE_URL as string });
  await app.execute("DELETE FROM users");
  app.close();
});

describe("the daily chores run per user (lane 71754, 71738 row 9, 71740 A4)", () => {
  it("an active friend's planted drift is recorded and healed, and their payload carries the healed totals", async () => {
    process.env.SIGNUPS = "invite";
    await plantDrift(F);
    const out = await runDailyChores(admin);
    expect(adminCalls).toEqual(["recompute", "rebuild"]);
    expect(out.friends).toBe("1 ok, 0 failed");
    const drift = JSON.parse((await meta(F, "alltime_drift"))!) as { stored: { durationMs: number }; recomputed: { durationMs: number } };
    expect(drift.stored.durationMs).toBe(F1_ALLTIME.durationMs + 1000);
    expect(drift.recomputed.durationMs).toBe(F1_ALLTIME.durationMs);
    expect(JSON.parse((await meta(F, "alltime_stats"))!).durationMs).toBe(F1_ALLTIME.durationMs);
    expect(JSON.parse((await meta(F, "home_payload"))!).allTime.durationMs).toBe(F1_ALLTIME.durationMs);
  });

  it("a friend who is not active, and every friend under SIGNUPS=owner, is left alone", async () => {
    process.env.SIGNUPS = "invite";
    await plantDrift(R);
    const app = createClient({ url: process.env.APP_DATABASE_URL as string });
    await app.execute({ sql: "UPDATE users SET status = 'revoked' WHERE uid = ?", args: [R] });
    app.close();
    expect((await runDailyChores(admin)).friends).toBeUndefined();
    expect(await meta(R, "alltime_drift")).toBeNull();

    process.env.SIGNUPS = "owner";
    await plantDrift(G);
    expect((await runDailyChores(admin)).friends).toBeUndefined();
    expect(await meta(G, "alltime_drift")).toBeNull();
    expect(await meta(G, "home_payload")).toBeNull();
  });

  it("one friend's failure does not stop the next friend's chores", async () => {
    process.env.SIGNUPS = "invite";
    await plantDrift(H);
    await nameDb(K, dbOf(K));
    // K's database has lost its plays table: both of K's chores throw.
    await forUserAt(K, dbOf(K)).getLastSync();
    await exec(K, "DROP TABLE plays");
    vi.spyOn(console, "error").mockImplementation(() => {});
    const out = await runDailyChores(admin);
    expect(out.friends).toBe("1 ok, 1 failed");
    expect(JSON.parse((await meta(H, "alltime_stats"))!).durationMs).toBe(F1_ALLTIME.durationMs);
  });
});
