// T11 (PLAN.md §6.4, §12.3): the deletion job for B, including a token refresh for B finishing while
// it runs, then the retry that finishes it; and its refusals, each of which changes nothing. The
// app database and the telemetry store are the real modules over local files; Turso's Platform API
// is a map of local database files, so "destroyed" means the file and its entry are gone.
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createClient, type Client } from "@libsql/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { execDeletionStatements, updateTokensIfUnchanged } from "@/lib/app-db";
import { LEASE_WINDOW_MS, readOwner, runDeletion, withdrawInvite, type DeletionDeps } from "@/lib/deletion";
import { readIdentity, resolveSignIn } from "@/lib/identity-read";
import { appendLifecycle, deleteUserTelemetry } from "@/lib/telemetry-lifecycle";
import { appTokenStore } from "@/lib/token-store-app";
import { expectDeletionRefusesOtherNames, freshAppDb, seedApprovedInvite, seedUser } from "./harness";

const A = "aaaaaaaaaaaa"; // the admin
const B = "bbbbbbbbbbbb"; // the friend who leaves
const C = "cccccccccccc"; // another friend, who stays
const T0 = 1_800_000_000_000;
let db: ReturnType<typeof freshAppDb>;
let dir: string;
let files: Map<string, string>;
let destroyed: string[];
let tele: Client;
let clock: number;
const q = async (sql: string, args: Record<string, string | number> = {}) => (await db.raw().execute({ sql, args })).rows;

async function userFile(name: string, owner: string | null): Promise<void> {
  const file = path.join(dir, `${name}.db`);
  rmSync(file, { force: true });
  const c = createClient({ url: `file:${file}` });
  await c.execute("CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT)");
  await c.execute("CREATE TABLE plays (played_at TEXT, track_id TEXT)");
  if (owner !== null) await c.execute({ sql: "INSERT INTO meta VALUES ('owner_uid', ?)", args: [owner] });
  await c.execute({ sql: "INSERT INTO plays VALUES ('2026-10-16T00:00:00Z', ?)", args: [`${name}-only-track`] });
  c.close();
  files.set(name, file);
}

async function dump(name: string): Promise<unknown[]> {
  const c = createClient({ url: `file:${files.get(name)}` });
  const out = [...(await c.execute("SELECT * FROM meta ORDER BY key")).rows, ...(await c.execute("SELECT * FROM plays")).rows];
  c.close();
  return out;
}

function deps(over: Partial<DeletionDeps> = {}): DeletionDeps {
  return {
    exec: execDeletionStatements,
    databases: async () => [...files.keys()],
    async ownerOf(name) {
      const file = files.get(name);
      if (!file) return null;
      const c = createClient({ url: `file:${file}` });
      const r = await c.execute("SELECT value FROM meta WHERE key = 'owner_uid'");
      c.close();
      return r.rows[0] ? String(r.rows[0].value) : "";
    },
    async destroy(name) {
      const file = files.get(name);
      if (file) rmSync(file);
      files.delete(name);
      destroyed.push(name);
    },
    telemetry: { deleteUser: deleteUserTelemetry, appendLifecycle },
    now: () => clock,
    by: "test",
    ...over,
  };
}

const appRows = async (uid: string) => ({
  tokens: (await q("SELECT count(*) AS n FROM user_tokens WHERE uid = :u", { u: uid }))[0].n,
  queue: (await q("SELECT count(*) AS n FROM sync_state WHERE uid = :u", { u: uid }))[0].n,
  lock: (await q("SELECT count(*) AS n FROM app_meta WHERE key = :k", { k: `lock:spotify_refresh:${uid}` }))[0].n,
  request: (await q("SELECT count(*) AS n FROM requests WHERE uid = :u", { u: uid }))[0].n,
});
// The three telemetry tables that hold one user's rows: the Spotify call log, the browser's
// metrics and the CPU meter's per-user counts (/privacy names all three as diagnostic logs).
const teleRows = async (uid: string) =>
  Number(
    (
      await tele.execute({
        sql: `SELECT (SELECT count(*) FROM api_log WHERE user_id = ?) + (SELECT count(*) FROM client_metrics WHERE user_id = ?)
                   + (SELECT count(*) FROM cpu_meter WHERE user_id = ?) AS n`,
        args: [uid, uid, uid],
      })
    ).rows[0].n,
  );

const untouched = async () => {
  expect(destroyed).toEqual([]);
  expect(await appRows(B)).toEqual({ tokens: 1, queue: 1, lock: 1, request: 1 });
  expect(await teleRows(B)).toBe(3);
};

beforeEach(async () => {
  db = freshAppDb();
  dir = mkdtempSync(path.join(tmpdir(), "lazyboy-t11-"));
  files = new Map();
  destroyed = [];
  clock = T0;
  vi.stubEnv("TOKEN_KEYS", `v1:${randomBytes(32).toString("base64")}`);
  vi.stubEnv("SIGNUPS", "invite");
  vi.spyOn(console, "error").mockImplementation(() => {});
  const store = appTokenStore();
  await store.get(A as never);
  await seedUser(db.raw(), { uid: A, status: "active", admin: true });
  for (const u of [B, C]) {
    await seedUser(db.raw(), { uid: u, status: "active", accountId: `acct-${u}` });
    await store.set(u as never, { accessToken: `at-${u}`, refreshToken: `rt-${u}`, expiresAt: 4_000_000_000 });
    await q("INSERT INTO sync_state (uid, state, next_probe_at) VALUES (:u, 'idle', 0)", { u });
    await q("INSERT INTO app_meta (key, value) VALUES (:k, '1')", { k: `lock:spotify_refresh:${u}` });
    await q("INSERT INTO requests (id, email, name, status, created_at, status_at, terms_version, uid) VALUES (:id, :e, 'n', 'claimed', 0, 0, 't', :u)", {
      id: u.replace(/./g, "r").slice(0, 11) + u[0],
      e: `${u}@example.com`,
      u,
    });
  }
  await userFile("lazyboy", A);
  await userFile(`lb-u-${B}`, B);
  await userFile(`lb-u-${C}`, C);
  tele = createClient({ url: process.env.TURSO_DATABASE_URL! });
  await tele.execute("CREATE TABLE IF NOT EXISTS api_log (id INTEGER PRIMARY KEY, ts INTEGER, path TEXT, user_id TEXT)");
  await tele.execute("CREATE TABLE IF NOT EXISTS client_metrics (id INTEGER PRIMARY KEY, ts INTEGER, event TEXT, user_id TEXT)");
  await tele.execute(
    `CREATE TABLE IF NOT EXISTS cpu_meter (day TEXT NOT NULL, route TEXT NOT NULL, user_id TEXT NOT NULL, invocations INTEGER NOT NULL DEFAULT 0,
       cpu_us INTEGER NOT NULL DEFAULT 0, wall_ms INTEGER NOT NULL DEFAULT 0, bytes INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL,
       PRIMARY KEY (day, route, user_id))`,
  );
  await tele.execute("DELETE FROM api_log");
  await tele.execute("DELETE FROM client_metrics");
  await tele.execute("DELETE FROM cpu_meter");
  for (const u of [A, B, C]) {
    await tele.execute({ sql: "INSERT INTO api_log (ts, path, user_id) VALUES (1, '/v1/me/player', ?)", args: [u] });
    await tele.execute({ sql: "INSERT INTO client_metrics (ts, event, user_id) VALUES (1, 'paint', ?)", args: [u] });
    await tele.execute({ sql: "INSERT INTO cpu_meter (day, route, user_id, invocations, updated_at) VALUES ('2026-10-16', 'page /home', ?, 3, 1)", args: [u] });
  }
});
afterEach(() => {
  db.close();
  tele.close();
  rmSync(dir, { recursive: true, force: true });
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("T11: deleting B", () => {
  it("ends B's sessions, stops B's sync and grant, destroys B's database, deletes B's telemetry, and touches no one else", async () => {
    const before = { a: await dump("lazyboy"), c: await dump(`lb-u-${C}`), cRows: await appRows(C) };
    const readBeforeDeletion = (await q("SELECT blob FROM user_tokens WHERE uid = :u", { u: B }))[0].blob as string;

    expect(await runDeletion(B, deps())).toEqual({ kind: "pending", step: "window" });
    // Every session dies at its next request: the status is deleting and the epoch moved.
    const [u] = await q("SELECT status, session_epoch FROM users WHERE uid = :u", { u: B });
    expect(u).toEqual({ status: "deleting", session_epoch: 1 });
    expect(await readIdentity({ uid: B, ep: 0, auth_time: Math.floor(Date.now() / 1000) - 60 })).toEqual({ kind: "refused", reason: "status" });
    expect(await appRows(B)).toEqual({ tokens: 0, queue: 0, lock: 0, request: 0 });
    expect(destroyed).toEqual([`lb-u-${B}`]);
    expect(existsSync(path.join(dir, `lb-u-${B}.db`))).toBe(false);
    expect(await teleRows(B)).toBe(0);
    expect((await tele.execute("SELECT uid, action, by FROM lifecycle_log")).rows).toEqual([{ uid: B, action: "deleted", by: "test" }]);

    // A token refresh for B that read the old row before step 1 finishes now: it stores nothing,
    // and neither does a sign-in's write.
    expect(await updateTokensIfUnchanged(B, readBeforeDeletion, { blob: "v1.late", expiresAt: 9, rotated: false, now: 9 })).toBe(false);
    await expect(appTokenStore().set(B as never, { accessToken: "late", refreshToken: "late", expiresAt: 9 })).rejects.toThrow(/no live user/);
    expect((await appRows(B)).tokens).toBe(0);

    // After the lease window the retry finishes it: the row keeps only uid, account_id, status, status_at.
    clock = T0 + LEASE_WINDOW_MS;
    expect(await runDeletion(B, deps())).toEqual({ kind: "done" });
    const [gone] = await q("SELECT * FROM users WHERE uid = :u", { u: B });
    expect(gone).toMatchObject({ status: "deleted", status_at: T0 + LEASE_WINDOW_MS, account_id: `acct-${B}`, spotify_id: "", db_name: `deleted:${B}`, last_sign_in: null, terms_version: null });
    // A returning sign-in is told the account was deleted, and when.
    expect(await resolveSignIn({ id: "sp-b", account_id: `acct-${B}` })).toMatchObject({ kind: "refused", code: "AccountDeleted" });

    // Nobody else's anything moved.
    expect(await dump("lazyboy")).toEqual(before.a);
    expect(await dump(`lb-u-${C}`)).toEqual(before.c);
    expect(await appRows(C)).toEqual(before.cRows);
    expect(await teleRows(A)).toBe(3);
    expect(await teleRows(C)).toBe(3);
    expect((await q("SELECT status FROM users WHERE uid IN (:a, :c) ORDER BY uid", { a: A, c: C })).map((r) => r.status)).toEqual(["active", "active"]);

    // A second run is a no-op.
    destroyed = [];
    expect(await runDeletion(B, deps())).toEqual({ kind: "done" });
    expect(destroyed).toEqual([]);
    expect((await tele.execute("SELECT count(*) AS n FROM lifecycle_log")).rows[0].n).toBe(1);
  });

  it("resumes where it stopped: the Platform API down, then the telemetry store down, then both back", async () => {
    const down = async () => {
      throw new Error("down");
    };
    expect(await runDeletion(B, deps({ destroy: down }))).toEqual({ kind: "pending", step: "destroy" });
    expect((await q("SELECT status FROM users WHERE uid = :u", { u: B }))[0].status).toBe("deleting");
    expect(await runDeletion(B, deps({ telemetry: { deleteUser: down, appendLifecycle } }))).toEqual({ kind: "pending", step: "telemetry" });
    expect(await teleRows(B)).toBe(3);
    clock = T0 + 10 * LEASE_WINDOW_MS;
    expect(await runDeletion(B, deps())).toEqual({ kind: "done" });
    expect(await teleRows(B)).toBe(0);
    expect(files.has(`lb-u-${B}`)).toBe(false);
    // A retry never resets the clock it started: the status_at it kept is step 1's.
    expect((await q("SELECT status FROM users WHERE uid = :u", { u: B }))[0].status).toBe("deleted");
  });
});

describe("T11: a friend database a restore left with no users row (docs/SECURITY.md, Restores)", () => {
  // A nightly copy of lazyboy-app holds the admin's rows alone, so restoring from one leaves every
  // lb-u-<uid> unnamed. The runbook's stub row hands such a database to the deletion job.
  it("the runbook's stub row lets the job destroy the database and the uid's telemetry", async () => {
    const D = "dddddddddddd";
    await userFile(`lb-u-${D}`, D);
    await tele.execute({ sql: "INSERT INTO api_log (ts, path, user_id) VALUES (1, '/v1/me/player', ?)", args: [D] });
    await q(
      `INSERT INTO users (uid, spotify_id, db_name, status, status_at, is_admin, session_epoch, invited_at)
       VALUES (:u, 'orphan:' || :u, 'lb-u-' || :u, 'disabled', :now, 0, 1, 0)`,
      { u: D, now: T0 },
    );
    expect(await runDeletion(D, deps())).toEqual({ kind: "pending", step: "window" });
    clock = T0 + LEASE_WINDOW_MS;
    expect(await runDeletion(D, deps())).toEqual({ kind: "done" });
    expect(destroyed).toEqual([`lb-u-${D}`]);
    expect(await teleRows(D)).toBe(0);
    expect(await dump("lazyboy")).toHaveLength(2);
    expect(await appRows(B)).toEqual({ tokens: 1, queue: 1, lock: 1, request: 1 });
  });
});

describe("T11: a user restored under a new name (PLAN §12.5)", () => {
  // A restore makes lb-u-<uid>-r<N>, moves users.db_name to it and deletes the original's owner_uid,
  // leaving the original in place. The job destroys every database bound to the uid by that name, and
  // then finishes as any deletion does.
  const restoredTo = async (uid: string, name: string) => {
    await userFile(name, uid);
    await q("UPDATE users SET db_name = :n WHERE uid = :u", { n: name, u: uid });
  };
  const logged = async () => (await tele.execute({ sql: "SELECT action FROM lifecycle_log WHERE uid = ?", args: [B] })).rows.map((r) => r.action);
  const deletedAsAnyOther = async () => {
    const before = await logged();
    expect(await runDeletion(B, deps())).toEqual({ kind: "pending", step: "window" });
    clock = T0 + LEASE_WINDOW_MS;
    expect(await runDeletion(B, deps())).toEqual({ kind: "done" });
    const [gone] = await q("SELECT * FROM users WHERE uid = :u", { u: B });
    expect(gone).toMatchObject({ status: "deleted", status_at: T0 + LEASE_WINDOW_MS, account_id: `acct-${B}`, spotify_id: "", db_name: `deleted:${B}` });
    expect(await appRows(B)).toEqual({ tokens: 0, queue: 0, lock: 0, request: 0 });
    expect(await teleRows(B)).toBe(0);
    expect(await logged()).toEqual([...before, "deleted"]);
  };

  it("db_name is the restored name and the original is gone: the restored database is destroyed", async () => {
    files.delete(`lb-u-${B}`);
    await restoredTo(B, `lb-u-${B}-r1`);
    const before = { a: await dump("lazyboy"), c: await dump(`lb-u-${C}`), cRows: await appRows(C) };
    await deletedAsAnyOther();
    expect(destroyed).toEqual([`lb-u-${B}-r1`]);
    expect(await dump("lazyboy")).toEqual(before.a);
    expect(await dump(`lb-u-${C}`)).toEqual(before.c);
    expect(await appRows(C)).toEqual(before.cRows);
  });

  it("the original a restore left behind, with its owner_uid deleted, and an earlier restore's copy go too; no one else's", async () => {
    await userFile(`lb-u-${B}`, null);
    await userFile(`lb-u-${B}-r1`, B);
    await restoredTo(B, `lb-u-${B}-r2`);
    await userFile(`lb-u-${C}-r1`, C);
    // Names no restore makes, outside lb-u-<uid>-r<1-3 digits>: never the job's, whatever they hold.
    const lookalikes = [`lb-u-${B}-r1000`, `lb-u-${B}-r`, `lb-u-${B}-rx`, `lb-u-${B}x`, `lb-u-${B}-r1-old`];
    for (const name of lookalikes) await userFile(name, B);
    const others = ["lazyboy", `lb-u-${C}`, `lb-u-${C}-r1`, ...lookalikes];
    const before = await Promise.all(others.map(dump));
    await deletedAsAnyOther();
    expect([...destroyed].sort()).toEqual([`lb-u-${B}`, `lb-u-${B}-r1`, `lb-u-${B}-r2`]);
    expect([...files.keys()].filter((n) => n.startsWith(`lb-u-${B}`)).sort()).toEqual([...lookalikes].sort());
    expect(await Promise.all(others.map(dump))).toEqual(before);
  });

  it("a restore that never moved db_name leaves its copy: destroyed with the original", async () => {
    await userFile(`lb-u-${B}-r1`, B);
    await deletedAsAnyOther();
    expect([...destroyed].sort()).toEqual([`lb-u-${B}`, `lb-u-${B}-r1`]);
  });

  it("refuses, changing nothing, when one of the uid's databases is someone else's or the one it names has no owner", async () => {
    await userFile(`lb-u-${B}-r1`, C);
    expect(await runDeletion(B, deps())).toEqual({ kind: "refused", reason: "owner-mismatch" });
    await untouched();
    await userFile(`lb-u-${B}-r1`, null);
    await q("UPDATE users SET db_name = :n WHERE uid = :u", { n: `lb-u-${B}-r1`, u: B });
    expect(await runDeletion(B, deps())).toEqual({ kind: "refused", reason: "owner-mismatch" });
    await untouched();
  });

  it("withdrawing a restored invite destroys the restored database and the original", async () => {
    const D = "dddddddddddd";
    await q("INSERT INTO requests (id, email, name, status, created_at, status_at, terms_version) VALUES ('rrrrrrrrrrrd', 'd@example.com', 'n', 'pending', 0, 0, 't')");
    await seedApprovedInvite(db.raw(), { rid: "rrrrrrrrrrrd", uid: D, invitedAt: 0 });
    await userFile(`lb-u-${D}`, null);
    await restoredTo(D, `lb-u-${D}-r1`);
    expect(await withdrawInvite(D, deps())).toEqual({ kind: "done" });
    expect([...destroyed].sort()).toEqual([`lb-u-${D}`, `lb-u-${D}-r1`]);
    expect(await q("SELECT uid FROM users WHERE uid = :u", { u: D })).toEqual([]);
    expect(await q("SELECT id FROM requests WHERE id = 'rrrrrrrrrrrd'")).toEqual([]);
  });
});

describe("T11: §12.5's runbook ends in a row the job finishes on", () => {
  // A restore left lb-u-<uid> with its owner_uid deleted and the uid's data and owner in -r1. A row
  // naming that stripped original is refused by the open and by the job alike; the runbook names
  // the uid's database whose owner_uid is the uid instead, and the job takes both.
  const finishes = async (uid: string) => {
    expect(await runDeletion(uid, deps())).toEqual({ kind: "pending", step: "window" });
    clock = T0 + LEASE_WINDOW_MS;
    expect(await runDeletion(uid, deps())).toEqual({ kind: "done" });
    expect([...destroyed].sort()).toEqual([`lb-u-${uid}`, `lb-u-${uid}-r1`]);
    expect([...files.keys()].filter((n) => n.includes(uid))).toEqual([]);
    expect(await teleRows(uid)).toBe(0);
  };

  it("lazyboy-app restored to before a friend's restore: its row is pointed at the database the uid owns, then deleted", async () => {
    await userFile(`lb-u-${B}`, null);
    await userFile(`lb-u-${B}-r1`, B);
    // The older app copy's row still names the original.
    expect(await runDeletion(B, deps())).toEqual({ kind: "refused", reason: "owner-mismatch" });
    await untouched();
    await q("UPDATE users SET db_name = :n WHERE uid = :u", { n: `lb-u-${B}-r1`, u: B });
    await finishes(B);
  });

  it("the orphan stub for a friend who had been restored names the database the uid owns, and the job takes it and the original", async () => {
    const D = "dddddddddddd";
    await userFile(`lb-u-${D}`, null);
    await userFile(`lb-u-${D}-r1`, D);
    await tele.execute({ sql: "INSERT INTO api_log (ts, path, user_id) VALUES (1, '/v1/me/player', ?)", args: [D] });
    const stub = (db: string) =>
      q(
        `INSERT INTO users (uid, spotify_id, db_name, status, status_at, is_admin, session_epoch, invited_at)
         VALUES (:u, 'orphan:' || :u, :db, 'disabled', :now, 0, 1, 0)`,
        { u: D, db, now: T0 },
      );
    // The stub as it read before: the stripped original, refused.
    await stub(`lb-u-${D}`);
    expect(await runDeletion(D, deps())).toEqual({ kind: "refused", reason: "owner-mismatch" });
    expect(destroyed).toEqual([]);
    await q("DELETE FROM users WHERE uid = :u", { u: D });
    await stub(`lb-u-${D}-r1`);
    await finishes(D);
    expect(await appRows(B)).toEqual({ tokens: 1, queue: 1, lock: 1, request: 1 });
  });

  // Lane 0516's finding 3: a deletion destroyed the restore's copy, the one database carrying the uid,
  // and stopped on a Turso failure before the original. Step 3 never ran, so the lifecycle log has no
  // line for it and an app-database restore since then does not re-apply it; no database of the uid's
  // carries its owner_uid. The runbook names a copy turso db list does not show, which the job passes
  // over, and the job takes the original.
  const stoppedAfterTheCopy = async (uid: string) => {
    await userFile(`lb-u-${uid}`, null);
    await userFile(`lb-u-${uid}-r1`, uid);
    await q("UPDATE users SET db_name = :n WHERE uid = :u", { n: `lb-u-${uid}-r1`, u: uid });
    const originalDown = deps({
      async destroy(name) {
        if (name === `lb-u-${uid}`) throw new Error("503");
        await deps().destroy(name);
      },
    });
    expect(await runDeletion(uid, originalDown)).toEqual({ kind: "pending", step: "destroy" });
    expect([...files.keys()].filter((n) => n.includes(uid))).toEqual([`lb-u-${uid}`]);
  };

  it("a deletion stopped after the restore's copy, then lazyboy-app restored: the row names the gone copy and is deleted", async () => {
    await stoppedAfterTheCopy(B);
    // The app copy from before the friend's restore: the row active on the stripped original.
    await q("UPDATE users SET status = 'active', db_name = :n WHERE uid = :u", { n: `lb-u-${B}`, u: B });
    expect(await runDeletion(B, deps())).toEqual({ kind: "refused", reason: "owner-mismatch" });
    await q("UPDATE users SET status = 'disabled', db_name = :n WHERE uid = :u", { n: `lb-u-${B}-r1`, u: B });
    await finishes(B);
  });

  it("a deletion stopped after the restore's copy, then lazyboy-app restored from a nightly copy: the orphan stub names the gone copy", async () => {
    const D = "dddddddddddd";
    await seedUser(db.raw(), { uid: D, status: "active" });
    await stoppedAfterTheCopy(D);
    await q("DELETE FROM users WHERE uid = :u", { u: D });
    const stub = (db: string) =>
      q(
        `INSERT INTO users (uid, spotify_id, db_name, status, status_at, is_admin, session_epoch, invited_at)
         VALUES (:u, 'orphan:' || :u, :db, 'disabled', :now, 0, 1, 0)`,
        { u: D, db, now: T0 },
      );
    await stub(`lb-u-${D}`);
    expect(await runDeletion(D, deps())).toEqual({ kind: "refused", reason: "owner-mismatch" });
    await q("DELETE FROM users WHERE uid = :u", { u: D });
    await stub(`lb-u-${D}-r1`);
    await finishes(D);
    expect(await appRows(B)).toEqual({ tokens: 1, queue: 1, lock: 1, request: 1 });
  });
});

describe("T11: the checks before step 1 could not run", () => {
  const down = async (): Promise<never> => {
    throw new Error("503");
  };
  const events = async () => q("SELECT uid, code, alarmed FROM events ORDER BY id");

  it("a failed list or owner read changes nothing but one deletion-stalled event, which the run that starts clears", async () => {
    expect(await runDeletion(B, deps({ databases: down }))).toEqual({ kind: "pending", step: "check" });
    expect(await runDeletion(B, deps({ ownerOf: down }))).toEqual({ kind: "pending", step: "check" });
    await untouched();
    expect((await q("SELECT status, session_epoch FROM users WHERE uid = :u", { u: B }))[0]).toEqual({ status: "active", session_epoch: 0 });
    expect(await events()).toEqual([{ uid: B, code: "deletion-stalled", alarmed: 0 }]);
    expect(await runDeletion(B, deps())).toEqual({ kind: "pending", step: "window" });
    // Step 1 records friend-left (lane 71803, finding 71802-1) as it clears the stalled event.
    expect(await events()).toEqual([{ uid: B, code: "friend-left", alarmed: 0 }]);
  });

  it("an event a health check has reported stays; a row already deleting answers pending destroy and records none", async () => {
    expect(await runDeletion(B, deps({ databases: down }))).toEqual({ kind: "pending", step: "check" });
    await q("UPDATE events SET alarmed = 1");
    expect(await runDeletion(B, deps({ destroy: down }))).toEqual({ kind: "pending", step: "destroy" });
    expect(await runDeletion(B, deps({ databases: down }))).toEqual({ kind: "pending", step: "destroy" });
    expect(await events()).toEqual([
      { uid: B, code: "deletion-stalled", alarmed: 1 },
      { uid: B, code: "friend-left", alarmed: 0 },
    ]);
    clock = T0 + LEASE_WINDOW_MS;
    expect(await runDeletion(B, deps())).toEqual({ kind: "done" });
  });

  it("a copy with no meta table is the uid's by its name and is destroyed, as both runners read it; the row's own is refused", async () => {
    // Both runners' owner read (deletion.ts readOwner); before it, the runtime's threw here, and
    // every run stayed pending before step 1 (lane 0514's probe P4).
    const ownerOf = async (name: string) => {
      const file = files.get(name);
      if (!file) return null;
      const c = createClient({ url: `file:${file}` });
      try {
        return await readOwner((sql) => c.execute(sql));
      } finally {
        c.close();
      }
    };
    const noMeta = async (name: string) => {
      const c = createClient({ url: `file:${files.get(name)}` });
      await c.execute("DROP TABLE meta");
      c.close();
    };
    await userFile(`lb-u-${B}-r1`, B);
    await noMeta(`lb-u-${B}`);
    expect(await runDeletion(B, deps({ ownerOf }))).toEqual({ kind: "refused", reason: "owner-mismatch" });
    await untouched();
    await q("UPDATE users SET db_name = :n WHERE uid = :u", { n: `lb-u-${B}-r1`, u: B });
    expect(await runDeletion(B, deps({ ownerOf }))).toEqual({ kind: "pending", step: "window" });
    expect([...destroyed].sort()).toEqual([`lb-u-${B}`, `lb-u-${B}-r1`]);
  });
});

describe("T11: the refusals, each changing nothing", () => {
  it("never the admin", async () => {
    const before = await dump("lazyboy");
    expect(await runDeletion(A, deps())).toEqual({ kind: "refused", reason: "admin" });
    for (const status of ["revoked", "needs_reconnect", "disabled", "removed", "deleting"]) {
      await q("UPDATE users SET status = :s WHERE uid = :u", { s: status, u: A });
      expect(await runDeletion(A, deps()), status).toEqual({ kind: "refused", reason: "admin" });
    }
    expect(await dump("lazyboy")).toEqual(before);
    expect(destroyed).toEqual([]);
    expect(await teleRows(A)).toBe(3);
  });

  it("never a database the users row does not name as lb-u-<uid> or a restore's lb-u-<uid>-r<N>", async () => {
    // users.db_name is UNIQUE, so B's row cannot even name A's or C's database; these are the rest,
    // and a uid outside the alphabet naming its own lb-u-<uid> (harness.ts; planted-bugs.test.ts).
    await expectDeletionRefusesOtherNames(db.raw(), (uid) => runDeletion(uid, deps()));
    await untouched();
  });

  it("never a database whose owner_uid is not the departing uid", async () => {
    await userFile(`lb-u-${B}`, C);
    expect(await runDeletion(B, deps())).toEqual({ kind: "refused", reason: "owner-mismatch" });
    await userFile(`lb-u-${B}`, null);
    expect(await runDeletion(B, deps())).toEqual({ kind: "refused", reason: "owner-mismatch" });
    await untouched();
  });

  it("an unknown uid, or an unclaimed invite (withdrawn instead), is not deleted", async () => {
    expect(await runDeletion("dddddddddddd", deps())).toEqual({ kind: "refused", reason: "unknown" });
    await q("UPDATE users SET status = 'invited' WHERE uid = :u", { u: B });
    expect(await runDeletion(B, deps())).toEqual({ kind: "refused", reason: "status" });
    await untouched();
  });
});

describe("withdrawing an unclaimed invite (invite.mjs --revoke, the 14-day expiry)", () => {
  it("destroys its empty database and removes its row and request; refuses a claimed row", async () => {
    await q("INSERT INTO requests (id, email, name, status, created_at, status_at, terms_version) VALUES ('rrrrrrrrrrrd', 'd@example.com', 'n', 'pending', 0, 0, 't')");
    await seedApprovedInvite(db.raw(), { rid: "rrrrrrrrrrrd", uid: "dddddddddddd", invitedAt: 0 });
    await userFile("lb-u-dddddddddddd", "dddddddddddd");
    expect(await withdrawInvite("dddddddddddd", deps())).toEqual({ kind: "done" });
    expect(destroyed).toEqual(["lb-u-dddddddddddd"]);
    expect(await q("SELECT uid FROM users WHERE uid = 'dddddddddddd'")).toEqual([]);
    expect(await q("SELECT id FROM requests WHERE id = 'rrrrrrrrrrrd'")).toEqual([]);
    destroyed = [];
    expect(await withdrawInvite(B, deps())).toEqual({ kind: "refused", reason: "status" });
    expect(await withdrawInvite(A, deps())).toEqual({ kind: "refused", reason: "admin" });
    await untouched();
  });

  it("refuses, changing nothing, when one of its databases is someone else's", async () => {
    const D = "dddddddddddd";
    await q("INSERT INTO requests (id, email, name, status, created_at, status_at, terms_version) VALUES ('rrrrrrrrrrrd', 'd@example.com', 'n', 'pending', 0, 0, 't')");
    await seedApprovedInvite(db.raw(), { rid: "rrrrrrrrrrrd", uid: D, invitedAt: 0 });
    await userFile(`lb-u-${D}`, D);
    await userFile(`lb-u-${D}-r1`, C);
    const before = await dump(`lb-u-${D}-r1`);
    expect(await withdrawInvite(D, deps())).toEqual({ kind: "refused", reason: "owner-mismatch" });
    expect(destroyed).toEqual([]);
    expect(await dump(`lb-u-${D}-r1`)).toEqual(before);
    expect(await q("SELECT status, db_name FROM users WHERE uid = :u", { u: D })).toEqual([{ status: "invited", db_name: `lb-u-${D}` }]);
    expect(await q("SELECT status FROM requests WHERE id = 'rrrrrrrrrrrd'")).toEqual([{ status: "approved" }]);
  });

  // Lane 0518: no test failed a withdrawal's check or destroy, so one that withdrew anyway went unseen,
  // leaving the invite's databases with no row to reach them again. A restored invite, so the failed
  // destroy comes after the copy's.
  const D = "dddddddddddd";
  const down = async (): Promise<never> => {
    throw new Error("503");
  };
  const failures: [string, () => DeletionDeps, string[]][] = [
    ["the list", () => deps({ databases: down }), []],
    ["an owner read", () => deps({ ownerOf: down }), []],
    [
      "the original's destroy",
      () =>
        deps({
          async destroy(name) {
            if (name === `lb-u-${D}`) throw new Error("503");
            await deps().destroy(name);
          },
        }),
      [`lb-u-${D}-r1`],
    ],
  ];
  for (const [what, failing, gone] of failures) {
    it(`waits, keeping its row and request, when ${what} fails; the next run withdraws it`, async () => {
      await q("INSERT INTO requests (id, email, name, status, created_at, status_at, terms_version) VALUES ('rrrrrrrrrrrd', 'd@example.com', 'n', 'pending', 0, 0, 't')");
      await seedApprovedInvite(db.raw(), { rid: "rrrrrrrrrrrd", uid: D, invitedAt: 0 });
      await userFile(`lb-u-${D}`, null);
      await userFile(`lb-u-${D}-r1`, D);
      await q("UPDATE users SET db_name = :n WHERE uid = :u", { n: `lb-u-${D}-r1`, u: D });
      expect(await withdrawInvite(D, failing())).toEqual({ kind: "pending", step: "destroy" });
      expect(destroyed).toEqual(gone);
      expect(files.has(`lb-u-${D}`)).toBe(true);
      expect(await q("SELECT status, db_name FROM users WHERE uid = :u", { u: D })).toEqual([{ status: "invited", db_name: `lb-u-${D}-r1` }]);
      expect(await q("SELECT status FROM requests WHERE id = 'rrrrrrrrrrrd'")).toEqual([{ status: "approved" }]);
      expect(await withdrawInvite(D, deps())).toEqual({ kind: "done" });
      expect([...files.keys()].filter((n) => n.includes(D))).toEqual([]);
      expect(await q("SELECT uid FROM users WHERE uid = :u", { u: D })).toEqual([]);
      expect(await q("SELECT id FROM requests WHERE id = 'rrrrrrrrrrrd'")).toEqual([]);
    });
  }

  // Lane 0523: since a list without the row's own database waits, a failed list read as [] waits too
  // while that database exists, so the case above no longer sees it. After a stopped withdrawal has
  // destroyed the row's -r1, the original was found only in the list: a failed list must still wait.
  it("waits, keeping its row, request and original, when the list fails after a stopped withdrawal destroyed its -r1; the next run withdraws it", async () => {
    await q("INSERT INTO requests (id, email, name, status, created_at, status_at, terms_version) VALUES ('rrrrrrrrrrrd', 'd@example.com', 'n', 'pending', 0, 0, 't')");
    await seedApprovedInvite(db.raw(), { rid: "rrrrrrrrrrrd", uid: D, invitedAt: 0 });
    await userFile(`lb-u-${D}`, null);
    await q("UPDATE users SET db_name = :n WHERE uid = :u", { n: `lb-u-${D}-r1`, u: D });
    expect(await withdrawInvite(D, deps({ databases: down }))).toEqual({ kind: "pending", step: "destroy" });
    expect(destroyed).toEqual([]);
    expect([...files.keys()].filter((n) => n.includes(D))).toEqual([`lb-u-${D}`]);
    expect(await q("SELECT status, db_name FROM users WHERE uid = :u", { u: D })).toEqual([{ status: "invited", db_name: `lb-u-${D}-r1` }]);
    expect(await q("SELECT status FROM requests WHERE id = 'rrrrrrrrrrrd'")).toEqual([{ status: "approved" }]);
    expect(await withdrawInvite(D, deps())).toEqual({ kind: "done" });
    expect(destroyed).toEqual([`lb-u-${D}`]);
    expect(await q("SELECT uid FROM users WHERE uid = :u", { u: D })).toEqual([]);
  });

  // Lane 0524: the original is now looked up by name too, so a failed list read as [] waits in the
  // case above as well. An invite restored twice has a third database, the first restore's -r1,
  // which only the list finds: after a stopped withdrawal has destroyed the row's -r2 and the
  // original, a failed list must still wait. Since lane 0528 step 2 destroys -r1 before those two, a
  // withdrawal stops there only when its list left -r1 out (PLAN §12.3 step 2).
  it("waits, keeping its row, request and -r1, when the list fails after a stopped withdrawal of an invite restored twice left only -r1; the next run withdraws it", async () => {
    await q("INSERT INTO requests (id, email, name, status, created_at, status_at, terms_version) VALUES ('rrrrrrrrrrrd', 'd@example.com', 'n', 'pending', 0, 0, 't')");
    await seedApprovedInvite(db.raw(), { rid: "rrrrrrrrrrrd", uid: D, invitedAt: 0 });
    await userFile(`lb-u-${D}-r1`, null);
    await q("UPDATE users SET db_name = :n WHERE uid = :u", { n: `lb-u-${D}-r2`, u: D });
    expect(await withdrawInvite(D, deps({ databases: down }))).toEqual({ kind: "pending", step: "destroy" });
    expect(destroyed).toEqual([]);
    expect([...files.keys()].filter((n) => n.includes(D))).toEqual([`lb-u-${D}-r1`]);
    expect(await q("SELECT status, db_name FROM users WHERE uid = :u", { u: D })).toEqual([{ status: "invited", db_name: `lb-u-${D}-r2` }]);
    expect(await q("SELECT status FROM requests WHERE id = 'rrrrrrrrrrrd'")).toEqual([{ status: "approved" }]);
    expect(await withdrawInvite(D, deps())).toEqual({ kind: "done" });
    expect(destroyed).toEqual([`lb-u-${D}-r1`]);
    expect(await q("SELECT uid FROM users WHERE uid = :u", { u: D })).toEqual([]);
  });

  // Lane 0520: none of the three fails the destroy of the database the row names, which for an
  // invite never restored is its only one.
  it("waits, keeping its row and request, when a plain invite's one destroy fails; the next run withdraws it", async () => {
    await q("INSERT INTO requests (id, email, name, status, created_at, status_at, terms_version) VALUES ('rrrrrrrrrrrd', 'd@example.com', 'n', 'pending', 0, 0, 't')");
    await seedApprovedInvite(db.raw(), { rid: "rrrrrrrrrrrd", uid: D, invitedAt: 0 });
    await userFile(`lb-u-${D}`, D);
    expect(await withdrawInvite(D, deps({ destroy: down }))).toEqual({ kind: "pending", step: "destroy" });
    expect(files.has(`lb-u-${D}`)).toBe(true);
    expect(await q("SELECT status, db_name FROM users WHERE uid = :u", { u: D })).toEqual([{ status: "invited", db_name: `lb-u-${D}` }]);
    expect(await q("SELECT status FROM requests WHERE id = 'rrrrrrrrrrrd'")).toEqual([{ status: "approved" }]);
    expect(await withdrawInvite(D, deps())).toEqual({ kind: "done" });
    expect(destroyed).toEqual([`lb-u-${D}`]);
    expect(await q("SELECT uid FROM users WHERE uid = :u", { u: D })).toEqual([]);
  });

  it("the runtime's statement runner refuses anything but the deletion job's statements", async () => {
    await expect(execDeletionStatements([{ sql: "DELETE FROM users", args: {} }])).rejects.toThrow(/not a deletion statement/);
    expect((await q("SELECT count(*) AS n FROM users"))[0].n).toBe(3);
  });
});
