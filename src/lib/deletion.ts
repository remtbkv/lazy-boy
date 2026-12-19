// The deletion job (docs/multi-user/PLAN.md §12.3; decisions 21-24 as ruled). One module, run in
// the runtime for a friend's Disconnect and for the daily triggers (deletion-runtime.ts), and from
// the Mac for `user.mjs --remove`, so it imports nothing: the statements are data here, and each
// caller runs them over its own client (`exec`). Every step is idempotent, so a run cut off
// anywhere is finished by the next (the daily chores retry every `deleting` user).
//
// Before it touches anything it refuses the admin (nothing ever deletes Rem's data), any row whose
// database is not `lb-u-<uid>`, and any database whose `owner_uid` is not that uid.
//   1. status `deleting` and session_epoch + 1 (every session dies at its next request); the queue
//      row, the token row, the refresh lock and the request (it holds the e-mail) go. Token writes
//      land only for a live owner (app-db.ts LIVE), so a refresh in flight stores nothing after this.
//   2. `lb-u-<uid>` destroyed through Turso's Platform API.
//   3. the user's telemetry rows deleted, and one line appended to the lifecycle log (§12.5 re-applies
//      it after an app-database restore).
//   4. backups: none to wait for. Friends' databases are never dumped and the backup copies keep only
//      the admin's rows (RULINGS Oct 15 6:21 PM; the backup script's own check, ops/zenbook-backup).
//   5. after the 50-second lease window, the token, queue and lock rows deleted again and checked
//      gone; the users row becomes `deleted`, keeping only uid, account_id, status and status_at, so a
//      returning sign-in within five days is told the account was deleted and when (§5.1). The daily
//      chores delete the row at their last run before its fifth day ends (DELETED_ROW_SWEEP_MS).
//   6. (the page) the person is told to remove Lazy Boy at spotify.com/account/apps.

export type Stmt = { sql: string; args: Record<string, string | number | null> };
export type ExecResult = { rows: Record<string, unknown>[]; rowsAffected: number };

export type DeletionDeps = {
  /** Run statements on the app database as one write batch (a transaction). */
  exec: (stmts: Stmt[]) => Promise<ExecResult[]>;
  /** The `owner_uid` in a user database's `meta`; null when the database does not exist. */
  ownerOf: (dbName: string) => Promise<string | null>;
  /** Destroy a user database; resolves when it is gone (already absent counts). */
  destroy: (dbName: string) => Promise<void>;
  telemetry: {
    deleteUser: (uid: string) => Promise<void>;
    appendLifecycle: (e: LifecycleEntry) => Promise<void>;
  };
  now: () => number;
  /** Who ran it, for the lifecycle log: "runtime" or "user.mjs". */
  by: string;
};

export type LifecycleEntry = { at: number; uid: string; action: string; by: string };

export type DeletionRefusal = "unknown" | "admin" | "name" | "owner-mismatch" | "status";
export type DeletionOutcome =
  | { kind: "refused"; reason: DeletionRefusal }
  | { kind: "pending"; step: "destroy" | "telemetry" | "window" }
  | { kind: "done" };

/** The lease window (app-db.ts LEASE_MS): a step that leased the user before step 1 has finished
 *  writing, or been refused, by then. */
export const LEASE_WINDOW_MS = 50_000;
/** A `deleted` row is kept at most this long (§12.3 step 5; /privacy: five days). */
export const DELETED_ROW_TTL_MS = 5 * 86_400_000;
/** The daily chores delete a `deleted` row this old: they run at most 26 hours apart (the tick runs
 *  them once `daily_at` is that old), so no row waits for a run past DELETED_ROW_TTL_MS. */
export const DELETED_ROW_SWEEP_MS = DELETED_ROW_TTL_MS - 26 * 3_600_000;

// Every status a deletion may start from. Not provisioning or invited (an unclaimed invite is
// withdrawn: `withdrawInvite`), and never the admin, whatever his status.
const DELETABLE = ["active", "needs_reconnect", "revoked", "disabled", "removed", "deleting"];

const userDb = (uid: string) => `lb-u-${uid}`;
const lockKey = (uid: string) => `lock:spotify_refresh:${uid}`;
const telemetryMark = (uid: string) => `deleted_telemetry:${uid}`;
const IF_DELETING = "EXISTS (SELECT 1 FROM users WHERE uid = :uid AND status = 'deleting')";

export const DELETION_SQL = {
  readUser: "SELECT uid, db_name, is_admin, status, status_at, account_id FROM users WHERE uid = :uid",
  markDeleting: `UPDATE users SET status = 'deleting', status_at = :now, session_epoch = session_epoch + 1
                 WHERE uid = :uid AND status = :from AND status_at = :at AND is_admin = 0`,
  dropQueue: `DELETE FROM sync_state WHERE uid = :uid AND ${IF_DELETING}`,
  dropTokens: `DELETE FROM user_tokens WHERE uid = :uid AND ${IF_DELETING}`,
  dropLock: `DELETE FROM app_meta WHERE key = :lock AND ${IF_DELETING}`,
  dropRequest: `DELETE FROM requests WHERE uid = :uid AND ${IF_DELETING}`,
  readMark: "SELECT value FROM app_meta WHERE key = :mark",
  setMark: "INSERT INTO app_meta (key, value) VALUES (:mark, '1') ON CONFLICT(key) DO NOTHING",
  remaining: `SELECT (SELECT count(*) FROM user_tokens WHERE uid = :uid)
                   + (SELECT count(*) FROM sync_state WHERE uid = :uid)
                   + (SELECT count(*) FROM app_meta WHERE key = :lock) AS n`,
  markDeleted: `UPDATE users SET status = 'deleted', status_at = :now, spotify_id = '', db_name = 'deleted:' || uid,
                       terms_version = NULL, terms_accepted_at = NULL, claimed_at = NULL, last_sign_in = NULL
                WHERE uid = :uid AND status = 'deleting'`,
  dropMark: "DELETE FROM app_meta WHERE key = :mark",
  withdraw: `DELETE FROM users WHERE uid = :uid AND status IN ('provisioning', 'invited') AND account_id IS NULL AND is_admin = 0`,
  withdrawRequest: `DELETE FROM requests WHERE uid = :uid AND status IN ('pending', 'approved')`,
  refusedEvent: "INSERT INTO events (at, uid, code) VALUES (:now, :uid, 'deletion-refused')",
} as const;

// The telemetry store's statements (§4.1, §12.3 step 3, §12.5). Every table with a `user_id`
// column holds rows of one user each (api_log, client_metrics, the capacity meter's cpu_meter, and
// any a later lane adds); the tables are found when the step runs, so a new one is covered without
// a list to keep. `lifecycle_log` names users by `uid`, not `user_id`: it is the record of the
// deletion itself, which §12.5 re-applies after a restore.
export const TELEMETRY_SQL = {
  userTables: `SELECT m.name AS name FROM sqlite_master m, pragma_table_info(m.name) p
               WHERE m.type = 'table' AND p.name = 'user_id' ORDER BY m.name`,
  deleteRows: (table: string) => {
    if (!/^[a-z_]+$/.test(table)) throw new Error(`telemetry: not a table name: ${table}`);
    return `DELETE FROM ${table} WHERE user_id = :uid`;
  },
  lifecycleTable: `CREATE TABLE IF NOT EXISTS lifecycle_log (
                     id INTEGER PRIMARY KEY, at INTEGER NOT NULL, uid TEXT NOT NULL, action TEXT NOT NULL, by TEXT NOT NULL)`,
  appendLifecycle: "INSERT INTO lifecycle_log (at, uid, action, by) VALUES (:at, :uid, :action, :by)",
  hasLifecycle: "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'lifecycle_log'",
  pruneLifecycle: "DELETE FROM lifecycle_log WHERE at <= :before",
} as const;

/** A lifecycle line is kept this long, then the daily chores delete it, as they do a `deleted` row
 *  (lane 71737 F2: a deleted friend's uid outlived the account here with no limit). §12.5 reads the
 *  log only after an app-database restore, and Turso's point-in-time window is one day. */
export const LIFECYCLE_LOG_SWEEP_MS = DELETED_ROW_SWEEP_MS;

type TelemetryExec = (stmt: string | { sql: string; args: Record<string, string> }) => Promise<{ rows: ArrayLike<Record<string, unknown>> }>;

/** Every telemetry row tagged with `uid`, over the caller's client: the runtime's and the Mac's. */
export async function deleteTelemetryRows(uid: string, execute: TelemetryExec): Promise<void> {
  const tables = Array.from((await execute(TELEMETRY_SQL.userTables)).rows, (r) => String(r.name));
  for (const table of tables) await execute({ sql: TELEMETRY_SQL.deleteRows(table), args: { uid } });
}

// Each statement gets exactly the names its SQL uses: Turso refuses an arg it does not name
// (docs/GOTCHAS.md).
const s = (sql: string, args: Stmt["args"]): Stmt => ({ sql, args });

type Row = { db: string; admin: boolean; status: string; statusAt: number };
async function readRow(deps: DeletionDeps, uid: string): Promise<Row | null> {
  const [r] = await deps.exec([s(DELETION_SQL.readUser, { uid })]);
  const x = r.rows[0];
  return x ? { db: String(x.db_name), admin: Number(x.is_admin) === 1, status: String(x.status), statusAt: Number(x.status_at) } : null;
}

/** The refusals every path shares: the admin, a database the row does not name as `lb-u-<uid>`,
 *  a database whose `owner_uid` is someone else's or missing. Returns whether the database still
 *  exists. `ownerlessIsOwn`: a `provisioning` row's withdrawal, whose crashed `invite.mjs --approve`
 *  created the database and stopped before writing the owner key it writes last (71712-2). */
async function guard(deps: DeletionDeps, uid: string, row: Row, ownerlessIsOwn = false): Promise<{ refused: DeletionRefusal } | { exists: boolean }> {
  if (row.admin) return { refused: "admin" };
  if (row.db !== userDb(uid)) return { refused: "name" };
  const owner = await deps.ownerOf(row.db);
  if (owner !== null && owner !== uid && !(ownerlessIsOwn && owner === "")) return { refused: "owner-mismatch" };
  return { exists: owner !== null };
}

/** The row as a caller read it before the job ran (the daily chores' day-4 list): the deletion
 *  starts only from exactly this status and status_at, so a sign-in since then wins (71712-1). */
export type DeletionExpect = { status: string; statusAt: number };

/** Delete one user's account and data (§12.3). Resumable: call again until it answers done. */
export async function runDeletion(uid: string, deps: DeletionDeps, expect?: DeletionExpect): Promise<DeletionOutcome> {
  let row = await readRow(deps, uid);
  if (!row) return { kind: "refused", reason: "unknown" };
  if (row.admin) return { kind: "refused", reason: "admin" };
  if (row.status === "deleted") return { kind: "done" };
  if (!DELETABLE.includes(row.status)) return { kind: "refused", reason: "status" };
  if (expect && (row.status !== expect.status || row.statusAt !== expect.statusAt)) return { kind: "refused", reason: "status" };
  let g: Awaited<ReturnType<typeof guard>>;
  try {
    g = await guard(deps, uid, row);
  } catch {
    return { kind: "pending", step: "destroy" };
  }
  if ("refused" in g) {
    // A deletion someone asked for (a Disconnect, day 4, user.mjs) that the guard will not run:
    // the health check reports the code (`event`) so it reaches Rem (71712-5). Best effort.
    await deps.exec([s(DELETION_SQL.refusedEvent, { uid, now: deps.now() })]).catch(() => {});
    return { kind: "refused", reason: g.refused };
  }

  // Step 1, by compare-and-set from the status and status_at read (the caller's, when it read the
  // row first): a sign-in that moved the row first wins. A retry finds the row already `deleting`
  // and leaves its clock alone.
  if (row.status !== "deleting") {
    const now = deps.now();
    const [moved] = await deps.exec([
      s(DELETION_SQL.markDeleting, { uid, now, from: expect?.status ?? row.status, at: expect?.statusAt ?? row.statusAt }),
      s(DELETION_SQL.dropQueue, { uid }),
      s(DELETION_SQL.dropTokens, { uid }),
      s(DELETION_SQL.dropLock, { uid, lock: lockKey(uid) }),
      s(DELETION_SQL.dropRequest, { uid }),
    ]);
    if (moved.rowsAffected !== 1) return { kind: "refused", reason: "status" };
    row = { ...row, status: "deleting", statusAt: now };
  }

  // Step 2.
  if (g.exists) {
    try {
      await deps.destroy(row.db);
    } catch {
      return { kind: "pending", step: "destroy" };
    }
  }

  // Step 3, once.
  const mark = telemetryMark(uid);
  const [m] = await deps.exec([s(DELETION_SQL.readMark, { mark })]);
  if (!m.rows[0]) {
    try {
      await deps.telemetry.deleteUser(uid);
      await deps.telemetry.appendLifecycle({ at: deps.now(), uid, action: "deleted", by: deps.by });
    } catch {
      return { kind: "pending", step: "telemetry" };
    }
    await deps.exec([s(DELETION_SQL.setMark, { mark })]);
  }

  // Step 5, after the lease window.
  const t = deps.now();
  if (t - row.statusAt < LEASE_WINDOW_MS) return { kind: "pending", step: "window" };
  const lock = lockKey(uid);
  const [, , , left] = await deps.exec([
    s(DELETION_SQL.dropQueue, { uid }),
    s(DELETION_SQL.dropTokens, { uid }),
    s(DELETION_SQL.dropLock, { uid, lock }),
    s(DELETION_SQL.remaining, { uid, lock }),
  ]);
  if (Number(left.rows[0].n) !== 0) throw new Error(`deletion ${uid}: rows remain after the lease window`);
  await deps.exec([s(DELETION_SQL.markDeleted, { uid, now: t }), s(DELETION_SQL.dropMark, { mark })]);
  return { kind: "done" };
}

/** An unclaimed invite withdrawn (`invite.mjs --revoke`, the 14-day expiry, §12.1): its empty
 *  database destroyed and its row and request gone. The same refusals as a deletion. */
export async function withdrawInvite(uid: string, deps: DeletionDeps): Promise<DeletionOutcome> {
  const row = await readRow(deps, uid);
  if (!row) return { kind: "done" };
  if (row.admin) return { kind: "refused", reason: "admin" };
  if (row.status !== "provisioning" && row.status !== "invited") return { kind: "refused", reason: "status" };
  let g: Awaited<ReturnType<typeof guard>>;
  try {
    g = await guard(deps, uid, row, row.status === "provisioning");
    if ("refused" in g) return { kind: "refused", reason: g.refused };
    if (g.exists) await deps.destroy(row.db);
  } catch {
    return { kind: "pending", step: "destroy" };
  }
  await deps.exec([s(DELETION_SQL.withdrawRequest, { uid }), s(DELETION_SQL.withdraw, { uid })]);
  return { kind: "done" };
}
