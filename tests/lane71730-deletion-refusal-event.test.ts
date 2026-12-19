// Lane 71730, finding 71712-5: a Disconnect or a day-4 deletion that the guard refuses (`name`:
// the row names another database; `owner-mismatch`: the database's owner_uid is someone else's
// or missing) left no record, so a friend's standing deletion request reached Rem only if the
// friend wrote to him. runDeletion now records one `deletion-refused` event for the uid, which the
// hourly health check reports as `event` (health.ts: a code outside the grant and isolation lists).
// A refusal because the friend signed in again (`status`) records nothing: that is the intended
// outcome. Recording is best effort: a failed insert leaves the outcome unchanged.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { execDeletionStatements, getAppMeta, readHealth } from "@/lib/app-db";
import { runDeletion, type DeletionDeps } from "@/lib/deletion";
import { healthVerdict } from "@/lib/health";
import { freshAppDb, seedUser } from "./isolation/harness";

const T0 = 1_800_000_000_000;
const A = "aaaaaaaaaaaa";
const B = "bbbbbbbbbbbb";
const C = "cccccccccccc";
let db: ReturnType<typeof freshAppDb>;
let owners: Map<string, string>;
let destroyed: string[];
const q = async (sql: string, args: Record<string, string | number | null> = {}) => (await db.raw().execute({ sql, args })).rows;
const events = async () => (await q("SELECT uid, code, at FROM events ORDER BY id")).map((r) => ({ ...r }));

function deps(over: Partial<DeletionDeps> = {}): DeletionDeps {
  return {
    exec: execDeletionStatements,
    // converge/final's guard (restore8) also lists the organization's databases.
    databases: async () => [...owners.keys()],
    ownerOf: async (name) => owners.get(name) ?? null,
    destroy: async (name) => void destroyed.push(name),
    telemetry: { deleteUser: async () => {}, appendLifecycle: async () => {} },
    now: () => T0,
    by: "test",
    ...over,
  };
}

beforeEach(async () => {
  db = freshAppDb();
  await getAppMeta("schema_version");
  vi.spyOn(console, "error").mockImplementation(() => {});
  owners = new Map([[`lb-u-${B}`, B]]);
  destroyed = [];
  await seedUser(db.raw(), { uid: A, status: "active", admin: true });
  await seedUser(db.raw(), { uid: B, status: "active", statusAt: T0 - 1000 });
});
afterEach(() => {
  db.close();
  vi.restoreAllMocks();
});

describe("71712-5: a refused deletion leaves a record the health check reports", () => {
  it("owner-mismatch (another uid's owner, then none) records deletion-refused for the uid each time", async () => {
    owners.set(`lb-u-${B}`, C);
    expect(await runDeletion(B, deps())).toEqual({ kind: "refused", reason: "owner-mismatch" });
    owners.set(`lb-u-${B}`, "");
    expect(await runDeletion(B, deps())).toEqual({ kind: "refused", reason: "owner-mismatch" });
    expect(await events()).toEqual([
      { uid: B, code: "deletion-refused", at: T0 },
      { uid: B, code: "deletion-refused", at: T0 },
    ]);
    expect(destroyed).toEqual([]);
    expect((await q("SELECT status FROM users WHERE uid = :u", { u: B }))[0].status).toBe("active");

    const h = await readHealth(T0);
    expect(h.app.events).toEqual({ "deletion-refused": 2 });
    const v = healthVerdict({ isolationEvents: 0, ownerCapture: null, dailyAgeMs: null, quotaAhead: null, budgetMode: null, meterAgeMs: null, app: h.app });
    expect(v.reasons).toEqual(["event"]);
  });

  it("name (the row names a database that is not one of the uid's) records it too", async () => {
    await q("UPDATE users SET db_name = 'lb-u-dddddddddddd' WHERE uid = :u", { u: B });
    expect(await runDeletion(B, deps())).toEqual({ kind: "refused", reason: "name" });
    expect(await events()).toEqual([{ uid: B, code: "deletion-refused", at: T0 }]);
  });

  it("a status refusal and the admin refusal record nothing", async () => {
    // converge/final: a row no deletion starts from (an unclaimed invite) is the status refusal here;
    // the day-4 status check is lane 71720's, with its own test.
    await q("UPDATE users SET status = 'invited' WHERE uid = :u", { u: B });
    expect(await runDeletion(B, deps())).toEqual({ kind: "refused", reason: "status" });
    expect(await runDeletion(A, deps())).toEqual({ kind: "refused", reason: "admin" });
    expect(await events()).toEqual([]);
  });

  it("a failed event insert leaves the refusal as it was", async () => {
    owners.set(`lb-u-${B}`, C);
    const exec: DeletionDeps["exec"] = async (stmts) => {
      if (stmts.some((st) => /INSERT INTO events/.test(st.sql))) throw new Error("app database down");
      return execDeletionStatements(stmts);
    };
    expect(await runDeletion(B, deps({ exec }))).toEqual({ kind: "refused", reason: "owner-mismatch" });
    expect(await events()).toEqual([]);
  });
});
