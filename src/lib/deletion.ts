// The deletion job (docs/multi-user/PLAN.md §12.3; decisions 21-24 as ruled). One module, run in
// the runtime for a friend's Disconnect and for the daily triggers (deletion-runtime.ts), and from
// the Mac for `user.mjs --remove`, so it imports nothing: the statements are data here, and each
// caller runs them over its own client (`exec`). Every step is idempotent, so a run cut off
// anywhere is finished by the next (the daily chores retry every `deleting` user).
//
// A user's databases are the ones whose name holds their uid: `lb-u-<uid>`, and `lb-u-<uid>-r<N>` for
// each restore (§12.5 restores under a new name and leaves the original, its `owner_uid` deleted).
// Before it touches anything it refuses the admin (nothing ever deletes Rem's data), any row whose
// database is not one of the uid's, any database of the uid's whose `owner_uid` names someone else,
// and the row's own database unless its `owner_uid` is that uid. Those reads (Turso's list, each
// database's owner) come before step 1; a list that leaves out the row's own database or the
// original `lb-u-<uid>` while Turso has it counts as failed. When one fails on a row step 1 has not
// moved, nothing has changed: the job answers `pending: check` and records a `deletion-stalled`
// event, which the hourly health check reports, since the daily chores retry only `deleting` and
// day-4 `revoked` rows; step 1 clears the event if no check has reported it yet. On a row already
// `deleting` it answers `pending: destroy`, and the daily chores retry it.
//   1. status `deleting` and session_epoch + 1 (every session dies at its next request); the queue
//      row, the token row, the refresh lock and the request (it holds the e-mail) go. Token writes
//      land only for a live owner (app-db.ts LIVE), so a refresh in flight stores nothing after this.
//   2. every database of the uid's destroyed through Turso's Platform API, the row's own and the
//      original `lb-u-<uid>` last.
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
  /** The name of every database in the organization (Turso's list). */
  databases: () => Promise<string[]>;
  /** The `owner_uid` in a user database's `meta` (`readOwner`); null only when Turso answers 404 for the name. */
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
  | { kind: "pending"; step: "check" | "destroy" | "telemetry" | "window" }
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

/** Rem's hold on a friend's day-4 deletion (71736 F2): the app_meta key `deletion_hold:<uid>`,
 *  set and lifted by `user.mjs --hold` and `--unhold`; while it exists the daily chores do not
 *  start that friend's day-4 deletion. */
export const DELETION_HOLD_PREFIX = "deletion_hold:";

const userDb = (uid: string) => `lb-u-${uid}`;
/** Whether a database is the uid's: `lb-u-<uid>` or a restore's `lb-u-<uid>-r<N>`. The same names
 *  the destroy takes (turso-platform.ts, scripts/turso-mac.mjs), and no others. */
const isUsersDb = (uid: string, name: string) => /^(lb-u-[a-z2-7]{12})(-r[0-9]{1,3})?$/.exec(name)?.[1] === userDb(uid);
const lockKey = (uid: string) => `lock:spotify_refresh:${uid}`;
const telemetryMark = (uid: string) => `deleted_telemetry:${uid}`;
const IF_DELETING = "EXISTS (SELECT 1 FROM users WHERE uid = :uid AND status = 'deleting')";
const STALLED = "uid = :uid AND code = 'deletion-stalled' AND alarmed = 0";

export const DELETION_SQL = {
  readUser: "SELECT uid, db_name, is_admin, status, status_at, account_id FROM users WHERE uid = :uid",
  markDeleting: `UPDATE users SET status = 'deleting', status_at = :now, session_epoch = session_epoch + 1
                 WHERE uid = :uid AND status = :from AND is_admin = 0`,
  dropQueue: `DELETE FROM sync_state WHERE uid = :uid AND ${IF_DELETING}`,
  dropTokens: `DELETE FROM user_tokens WHERE uid = :uid AND ${IF_DELETING}`,
  dropLock: `DELETE FROM app_meta WHERE key = :lock AND ${IF_DELETING}`,
  dropRequest: `DELETE FROM requests WHERE uid = :uid AND ${IF_DELETING}`,
  // Friends (docs/FRIENDS.md §7): every row naming the uid, in step 1 and again in step 5.
  dropFriendLinks: `DELETE FROM friend_links WHERE (lo_uid = :uid OR hi_uid = :uid) AND ${IF_DELETING}`,
  dropFriendCode: `DELETE FROM friend_codes WHERE uid = :uid AND ${IF_DELETING}`,
  dropFriendPrefs: `DELETE FROM friend_prefs WHERE uid = :uid AND ${IF_DELETING}`,
  dropFriendSongs: `DELETE FROM friend_queue WHERE (from_uid = :uid OR to_uid = :uid) AND ${IF_DELETING}`,
  dropFriendReads: `DELETE FROM friend_reads WHERE uid = :uid AND ${IF_DELETING}`,
  readMark: "SELECT value FROM app_meta WHERE key = :mark",
  // Only while the row is `deleting`: a run that overlapped one which already finished and
  // dropped the mark sets nothing (lane 71712 finding 8).
  setMark: `INSERT INTO app_meta (key, value) SELECT :mark, '1' WHERE ${IF_DELETING} ON CONFLICT(key) DO NOTHING`,
  remaining: `SELECT (SELECT count(*) FROM user_tokens WHERE uid = :uid)
                   + (SELECT count(*) FROM sync_state WHERE uid = :uid)
                   + (SELECT count(*) FROM app_meta WHERE key = :lock) AS n`,
  markDeleted: `UPDATE users SET status = 'deleted', status_at = :now, spotify_id = '', db_name = 'deleted:' || uid,
                       terms_version = NULL, terms_accepted_at = NULL, claimed_at = NULL, last_sign_in = NULL
                WHERE uid = :uid AND status = 'deleting'`,
  dropMark: "DELETE FROM app_meta WHERE key = :mark",
  stalled: `INSERT INTO events (at, uid, code) SELECT :now, :uid, 'deletion-stalled' WHERE NOT EXISTS (SELECT 1 FROM events WHERE ${STALLED})`,
  clearStalled: `DELETE FROM events WHERE ${STALLED} AND ${IF_DELETING}`,
  holdInvite: `UPDATE users SET status = 'provisioning'
               WHERE uid = :uid AND status IN ('provisioning', 'invited') AND account_id IS NULL AND is_admin = 0`,
  releaseInvite: `UPDATE users SET status = :from
                  WHERE uid = :uid AND status = 'provisioning' AND account_id IS NULL AND is_admin = 0`,
  withdraw:`DELETE FROM users WHERE uid = :uid AND status IN ('provisioning', 'invited') AND account_id IS NULL AND is_admin = 0`,
  withdrawRequest: `DELETE FROM requests WHERE uid = :uid AND status IN ('pending', 'approved')`,
  refusedEvent: "INSERT INTO events (at, uid, code) VALUES (:now, :uid, 'deletion-refused')",
  // In step 1's batch, once: only the call whose markDeleting moved the row (status_at = :now) records it.
  leftEvent: `INSERT INTO events (at, uid, code) SELECT :now, :uid, 'friend-left'
              WHERE EXISTS (SELECT 1 FROM users WHERE uid = :uid AND status = 'deleting' AND status_at = :now)`,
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

// The owner read both runners make (turso-platform.ts userDatabaseOwner, scripts/turso-mac.mjs), so
// they answer alike: the value; "" for none, whether the `owner_uid` row is missing, NULL or there is
// no `meta` table at all (a copy whose import failed); any other failure throws, and the job waits.
export const OWNER_SQL = {
  read: "SELECT value FROM meta WHERE key = 'owner_uid'",
  hasMeta: "SELECT count(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'meta'",
} as const;

export async function readOwner(execute: (sql: string) => Promise<{ rows: ArrayLike<Record<string, unknown>> }>): Promise<string> {
  let rows: ArrayLike<Record<string, unknown>>;
  try {
    rows = (await execute(OWNER_SQL.read)).rows;
  } catch (e) {
    if (Number((await execute(OWNER_SQL.hasMeta)).rows[0]?.n) === 0) return "";
    throw e;
  }
  return rows[0]?.value == null ? "" : String(rows[0].value);
}

// Each statement gets exactly the names its SQL uses: Turso refuses an arg it does not name
// (docs/GOTCHAS.md).
const s = (sql: string, args: Stmt["args"]): Stmt => ({ sql, args });
const friendRows = (uid: string): Stmt[] => [
  s(DELETION_SQL.dropFriendLinks, { uid }),
  s(DELETION_SQL.dropFriendCode, { uid }),
  s(DELETION_SQL.dropFriendPrefs, { uid }),
  s(DELETION_SQL.dropFriendSongs, { uid }),
  s(DELETION_SQL.dropFriendReads, { uid }),
];

type Row = { db: string; admin: boolean; status: string; statusAt: number };
async function readRow(deps: DeletionDeps, uid: string): Promise<Row | null> {
  const [r] = await deps.exec([s(DELETION_SQL.readUser, { uid })]);
  const x = r.rows[0];
  return x ? { db: String(x.db_name), admin: Number(x.is_admin) === 1, status: String(x.status), statusAt: Number(x.status_at) } : null;
}

/** The refusals every path shares: the admin, a row that does not name one of the uid's databases,
 *  a database of the uid's whose `owner_uid` is someone else's, the row's own database without the
 *  uid as its `owner_uid`. Another of the uid's may have none: §12.5 deletes it from the original a
 *  restore replaced. Returns the uid's databases that still exist. The row's own database and the
 *  original `lb-u-<uid>` are looked up by name whatever the list says, since a run stopped after
 *  step 2 destroyed the row's own `-r<N>` leaves the original with the row naming a gone database
 *  (lane 0524); a list that leaves out either while Turso has it is cut short and throws, and the job
 *  waits (lane 0522). Any other restore of the uid's is found only in the list. A database Turso
 *  does not have is passed over, listed or not. The list's others come first and those two last, so
 *  step 2 destroys them in that order and a run stopped on any DELETE leaves one of the two for the
 *  next run's check (lane 0528). */
async function guard(deps: DeletionDeps, uid: string, row: Row): Promise<{ refused: DeletionRefusal } | { existing: string[] }> {
  if (row.admin) return { refused: "admin" };
  if (!isUsersDb(uid, row.db)) return { refused: "name" };
  const listed = await deps.databases();
  const byName = [...new Set([row.db, userDb(uid)])];
  const names = [...listed.filter((n) => !byName.includes(n) && isUsersDb(uid, n)), ...byName];
  const existing: string[] = [];
  for (const name of names) {
    const owner = await deps.ownerOf(name);
    if (owner === null) continue;
    if (byName.includes(name) && !listed.includes(name)) throw new Error(`deletion ${uid}: Turso's list does not name ${name}`);
    // A `provisioning` row's own database may have none: `invite.mjs --approve` stopped after it
    // created `lb-u-<uid>` for this freshly minted uid and before the `meta` keys (lane 71712 finding 2).
    const ownless = owner === "" && (name !== row.db || row.status === "provisioning");
    if (owner !== uid && !ownless) return { refused: "owner-mismatch" };
    existing.push(name);
  }
  return { existing };
}

/** Delete one user's account and data (§12.3). Resumable: call again until it answers done.
 *  `from`: the status a trigger read when it chose the uid (the day-4 run's `revoked`); a row
 *  that has moved off it since, and is not already `deleting`, is refused, so a friend who signed
 *  in again after the list was read keeps their account (lane 71712 finding 1). */
export async function runDeletion(uid: string, deps: DeletionDeps, from?: string): Promise<DeletionOutcome> {
  let row = await readRow(deps, uid);
  if (!row) return { kind: "refused", reason: "unknown" };
  if (row.admin) return { kind: "refused", reason: "admin" };
  if (row.status === "deleted") return { kind: "done" };
  if (!DELETABLE.includes(row.status)) return { kind: "refused", reason: "status" };
  if (from !== undefined && row.status !== from && row.status !== "deleting") return { kind: "refused", reason: "status" };
  let g: Awaited<ReturnType<typeof guard>>;
  try {
    g = await guard(deps, uid, row);
  } catch {
    if (row.status === "deleting") return { kind: "pending", step: "destroy" };
    await deps.exec([s(DELETION_SQL.stalled, { uid, now: deps.now() })]);
    return { kind: "pending", step: "check" };
  }
  if ("refused" in g) {
    // A deletion someone asked for (a Disconnect, day 4, user.mjs) that the guard will not run:
    // the health check reports the code (`event`) so it reaches Rem (71712-5). Best effort.
    await deps.exec([s(DELETION_SQL.refusedEvent, { uid, now: deps.now() })]).catch(() => {});
    return { kind: "refused", reason: g.refused };
  }

  // Step 1, by compare-and-set from the status read: a sign-in that moved the row first wins. A
  // retry finds the row already `deleting` and leaves its clock alone.
  if (row.status !== "deleting") {
    const now = deps.now();
    const [moved] = await deps.exec([
      s(DELETION_SQL.markDeleting, { uid, now, from: row.status }),
      s(DELETION_SQL.dropQueue, { uid }),
      s(DELETION_SQL.dropTokens, { uid }),
      s(DELETION_SQL.dropLock, { uid, lock: lockKey(uid) }),
      s(DELETION_SQL.dropRequest, { uid }),
      s(DELETION_SQL.clearStalled, { uid }),
      ...friendRows(uid),
      // The request row just dropped held the friend's e-mail, and Spotify's allowlist still holds
      // it: the health check reports `friend-left` (`event`) so Rem frees the seat (71802-1).
      s(DELETION_SQL.leftEvent, { uid, now }),
    ]);
    if (moved.rowsAffected !== 1) return { kind: "refused", reason: "status" };
    row = { ...row, status: "deleting", statusAt: now };
  }

  // Step 2.
  for (const name of g.existing) {
    try {
      await deps.destroy(name);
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
    await deps.exec([s(DELETION_SQL.setMark, { mark, uid })]);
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
    ...friendRows(uid),
  ]);
  if (Number(left.rows[0].n) !== 0) throw new Error(`deletion ${uid}: rows remain after the lease window`);
  await deps.exec([s(DELETION_SQL.markDeleted, { uid, now: t }), s(DELETION_SQL.dropMark, { mark })]);
  return { kind: "done" };
}

/** An unclaimed invite withdrawn (`invite.mjs --revoke`, the 14-day expiry, §12.1): its databases
 *  destroyed and its row and request gone. The same refusals as a deletion. Before any destroy the
 *  row is moved to `provisioning` by compare-and-set, which a claim (app-db.ts claimInvite, `invited`
 *  only) cannot take: a claim that landed first makes the withdrawal refuse and destroy nothing, and
 *  one that comes later finds nothing to claim (lane 71712 finding 6; lane 71760, 71724 F5). A failed
 *  destroy puts the row back as it was found, and the next withdrawal holds it again. */
export async function withdrawInvite(uid: string, deps: DeletionDeps): Promise<DeletionOutcome> {
  const row = await readRow(deps, uid);
  if (!row) return { kind: "done" };
  if (row.admin) return { kind: "refused", reason: "admin" };
  if (row.status !== "provisioning" && row.status !== "invited") return { kind: "refused", reason: "status" };
  let g: Awaited<ReturnType<typeof guard>>;
  try {
    g = await guard(deps, uid, row);
    if ("refused" in g) return { kind: "refused", reason: g.refused };
    const [held] = await deps.exec([s(DELETION_SQL.holdInvite, { uid })]);
    if (held.rowsAffected !== 1) return { kind: "refused", reason: "status" };
  } catch {
    return { kind: "pending", step: "destroy" };
  }
  try {
    for (const name of g.existing) await deps.destroy(name);
  } catch {
    // A stopped run leaves the row as it found it; the next run holds it again.
    await deps.exec([s(DELETION_SQL.releaseInvite, { uid, from: row.status })]).catch(() => {});
    return { kind: "pending", step: "destroy" };
  }
  await deps.exec([s(DELETION_SQL.withdrawRequest, { uid }), s(DELETION_SQL.withdraw, { uid })]);
  return { kind: "done" };
}
