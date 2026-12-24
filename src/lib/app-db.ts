// Every statement the runtime runs on the app database, `lazyboy-app` (docs/multi-user/PLAN.md
// §4.2, §5.1-5.3, §6.2 layer 7): identity, encrypted tokens, locks, global keys and events, no
// listening data. A short list on purpose, so a reviewer can read it in one sitting; the
// schema itself is src/lib/app-schema.ts. The statements that take no uid (the sign-in lookup
// by account_id, the admin's first binding, the global keys) are cross-user by design and each
// has a test (tests/isolation/app-db.test.ts, T6).
//
// The client is built here and nowhere else, over makeStoreFetch (the gzip pin, the retry
// ladder, the Request rebuilt per attempt), with `https://` URLs only: @libsql/client sends
// `libsql://` over WebSockets, where the fetch override does not apply (PLAN.md §4.2).
// APP_DATABASE_URL unset means dev: a local file beside the dev store, its own app database
// with its own key (§5.5). Dev never holds production's URL, and a deployment never runs
// without one.
import "server-only";
import fs from "node:fs";
import path from "node:path";
import { createClient, type Client, type InStatement, type ResultSet } from "@libsql/client";
import { APP_SCHEMA, APP_SCHEMA_VERSION, appSchemaBatches, USER_STATUSES, type UserStatus } from "@/lib/app-schema";
import { quotaDay } from "@/lib/brake";
import { DELETION_HOLD_PREFIX, DELETION_SQL, type ExecResult as DeletionExecResult, type Stmt as DeletionStmt } from "@/lib/deletion";
import { confirmedDeadGrant, GRANT_WIDE_HOLD_MS, type GrantVerdict } from "@/lib/grant-policy";
import type { AppHealth } from "@/lib/health";
import { friendsLinkingOn, isUidShape, mintUid, newUid, signupsMode, type IdentityRow, type Uid } from "@/lib/identity";
import { isRequestState, nextRequestState, OPEN_WAITING, type RequestAction, type RequestStatus } from "@/lib/request-states";
import { makeStoreFetch, type FetchLike } from "@/lib/store-fetch";
import { TERMS_VERSION } from "@/lib/terms";

export { APP_SCHEMA, APP_SCHEMA_VERSION, USER_STATUSES, type UserStatus };

type Env = Record<string, string | undefined>;

/** Where the app database is, by environment. Throws rather than fall back on a deployment. */
export function appDatabaseUrl(env: Env = process.env): string {
  const deployed = env.VERCEL_ENV === "production" || env.VERCEL_ENV === "preview";
  const url = env.APP_DATABASE_URL?.trim();
  if (url) {
    if (url.startsWith("https://")) {
      // The Zenbook's tick worker (ops/zenbook-tick) reads and writes production's app database
      // on a leased token; it is not VERCEL_ENV=production, so it never applies a schema step.
      if (env.VERCEL_ENV !== "production" && env.LB_TICK_WORKER !== "1") {
        throw new Error("APP_DATABASE_URL: a remote app database is production's; dev runs its own file");
      }
      return url;
    }
    if (url.startsWith("file:") && !deployed) return url;
    throw new Error("APP_DATABASE_URL must be https:// (libsql:// rides WebSockets, outside the store fetch)");
  }
  if (deployed) throw new Error("APP_DATABASE_URL is unset");
  // Beside the dev store's file (data/ in dev, the throwaway directory under npm test).
  const dev = env.TURSO_DATABASE_URL?.startsWith("file:") ? env.TURSO_DATABASE_URL.slice(5) : null;
  const dir = dev ? path.dirname(dev) : path.join(process.cwd(), "data");
  return `file:${path.join(dir, "app.db")}`;
}

// One client per process, rebuilt if the URL changes (which only tests do). `ok` once its
// schema check has passed, so the tick's own statements skip theirs.
const g = globalThis as unknown as { __lbAppDb?: { url: string; ready: Promise<Client>; ok?: boolean } };

function appClient(): Promise<Client> {
  const url = appDatabaseUrl();
  if (g.__lbAppDb?.url === url) return g.__lbAppDb.ready;
  const ready = openApp(url);
  const entry: { url: string; ready: Promise<Client>; ok?: boolean } = { url, ready };
  g.__lbAppDb = entry;
  ready.then(
    () => {
      entry.ok = true;
    },
    () => {
      if (g.__lbAppDb === entry) g.__lbAppDb = undefined;
    },
  );
  return ready;
}

function buildClient(url: string, fetchImpl: FetchLike): Client {
  const local = url.startsWith("file:");
  if (local) fs.mkdirSync(path.dirname(url.slice(5)), { recursive: true });
  return createClient({
    url,
    authToken: local ? undefined : process.env.TURSO_AUTH_TOKEN,
    intMode: "number",
    fetch: fetchImpl,
  });
}

// Production code alone applies additive steps to a remote database; dev applies them to its own
// file. Anything else refuses and waits for the production deploy (§4.5).
const appliesSteps = (url: string) => url.startsWith("file:") || process.env.VERCEL_ENV === "production";

async function openApp(url: string): Promise<Client> {
  const client = buildClient(url, makeStoreFetch());
  await ensureAppSchema(client, appliesSteps(url));
  return client;
}

/** Bring the database to the code's version, or refuse (PLAN.md §4.5). One read when current. */
export async function ensureAppSchema(client: Client, mayApply: boolean): Promise<void> {
  let version = 0;
  let minReader = 0;
  try {
    const r = await client.execute(
      "SELECT key, value FROM app_meta WHERE key IN ('schema_version', 'min_reader')",
    );
    for (const row of r.rows) {
      if (row.key === "schema_version") version = Number(row.value);
      if (row.key === "min_reader") minReader = Number(row.value);
    }
  } catch (e) {
    if (!/no such table/i.test(String(e))) throw e;
  }
  if (minReader > APP_SCHEMA_VERSION) throw new Error("app database: needs newer code (min_reader)");
  if (version >= APP_SCHEMA_VERSION) return;
  if (APP_SCHEMA.some((s) => s.version > version && s.kind === "rebuild")) {
    throw new Error("app database: waiting for the migrate script");
  }
  if (!mayApply) throw new Error("app database: behind the code; waiting for the production deploy");
  for (const batch of appSchemaBatches(version, minReader)) {
    try {
      await client.batch(batch, "write");
    } catch (e) {
      // Two cold instances can both read the old version; the second's ALTER (steps 7, 8) fails with
      // "duplicate column name" and its whole batch rolls back. When the version has moved since this
      // open read it, the other instance applied the step: start again from there (lane 72730, review
      // of 72716 nit 3). Otherwise the error stands.
      if (!/duplicate column name/i.test(String(e))) throw e;
      const now = await client.execute("SELECT value FROM app_meta WHERE key = 'schema_version'");
      if (!(Number(now.rows[0]?.value) > version)) throw e;
      return ensureAppSchema(client, mayApply);
    }
  }
}

const one = async (stmt: InStatement) => (await appClient()).execute(stmt);

// ── users ───────────────────────────────────────────────────────────────────────────────

export type UserRow = {
  uid: string;
  accountId: string | null;
  spotifyId: string;
  dbName: string;
  status: UserStatus;
  statusAt: number;
  isAdmin: boolean;
  sessionEpoch: number;
};
const USER_COLS = "uid, account_id, spotify_id, db_name, status, status_at, is_admin, session_epoch";
const toUser = (r: Record<string, unknown>): UserRow => ({
  uid: String(r.uid),
  accountId: r.account_id == null ? null : String(r.account_id),
  spotifyId: String(r.spotify_id),
  dbName: String(r.db_name),
  status: String(r.status) as UserStatus,
  statusAt: Number(r.status_at),
  isAdmin: Number(r.is_admin) === 1,
  sessionEpoch: Number(r.session_epoch),
});

/** The identity read every later request makes (PLAN.md §5.1): identity, token, capture health
 *  and the cooldown in one statement of primary-key probes. */
export type AppIdentityRow = IdentityRow & {
  dbName: string;
  blob: string | null;
  expiresAt: number | null;
  syncState: string | null;
  lastOkAt: number | null;
  lastHarvestAt: number | null;
  rpCooldown: string | null;
  /** When a friend claimed their invite; Home's new-store note lasts 30 minutes from it (71756 F4). */
  claimedAt: number | null;
};
const num = (v: unknown) => (v == null ? null : Number(v));

export async function readIdentityRow(uid: string): Promise<AppIdentityRow | null> {
  const r = await one({
    sql: `SELECT u.status, u.session_epoch, u.is_admin, u.db_name, u.claimed_at,
                 t.blob, t.expires_at, s.state, s.last_ok_at, s.last_harvest_at,
                 (SELECT value FROM app_meta WHERE key = 'cooldown:recently-played') AS rp_cooldown
          FROM users u
          LEFT JOIN user_tokens t ON t.uid = u.uid
          LEFT JOIN sync_state  s ON s.uid = u.uid
          WHERE u.uid = :uid`,
    args: { uid },
  });
  const x = r.rows[0];
  if (!x) return null;
  return {
    status: String(x.status),
    sessionEpoch: Number(x.session_epoch),
    isAdmin: Number(x.is_admin) === 1,
    dbName: String(x.db_name),
    blob: x.blob == null ? null : String(x.blob),
    expiresAt: num(x.expires_at),
    syncState: x.state == null ? null : String(x.state),
    lastOkAt: num(x.last_ok_at),
    lastHarvestAt: num(x.last_harvest_at),
    rpCooldown: x.rp_cooldown == null ? null : String(x.rp_cooldown),
    claimedAt: num(x.claimed_at),
  };
}

/** Sign-in's lookup (cross-user by design): the row Spotify's stable account_id links to. */
export async function findUserByAccountId(accountId: string): Promise<UserRow | null> {
  const r = await one({ sql: `SELECT ${USER_COLS} FROM users WHERE account_id = :aid`, args: { aid: accountId } });
  return r.rows[0] ? toUser(r.rows[0]) : null;
}

/** The admin's first Phase 2 sign-in binds his account_id (PLAN.md §11.4 step 1), once, and
 *  only on the admin row naming that Spotify id (cross-user by design: no uid yet). */
export async function bindAdminAccount(accountId: string, spotifyId: string, now: number): Promise<UserRow | null> {
  const r = await one({
    sql: `UPDATE users SET account_id = :aid, last_sign_in = :now
          WHERE is_admin = 1 AND account_id IS NULL AND spotify_id = :sid
          RETURNING ${USER_COLS}`,
    args: { aid: accountId, sid: spotifyId, now },
  });
  return r.rows[0] ? toUser(r.rows[0]) : null;
}

/** A returning sign-in: stamp it, and follow a changed Spotify id (account_id is the link). */
export async function recordSignIn(uid: string, spotifyId: string, now: number): Promise<void> {
  await one({
    sql: "UPDATE users SET last_sign_in = :now, spotify_id = :sid WHERE uid = :uid",
    args: { uid, sid: spotifyId, now },
  });
  // A friend back from 30 days without a sign-in sits up to 2 hours from their next step
  // (harvest-policy.ts dormant): the sign-in brings it to now. A backoff keeps its time.
  await one({
    sql: "UPDATE sync_state SET next_probe_at = :now WHERE uid = :uid AND next_probe_at > :now AND state != 'backoff'",
    args: { uid, now },
  });
}

/** The one writer of `users.status` (PLAN.md §4.2): a compare-and-set from the status the
 *  caller read, stamping `status_at`. True when this call moved the row; false when someone
 *  else moved it first, so a returning sign-in and the deletion job cannot both win. */
export async function moveStatus(uid: string, from: UserStatus, to: UserStatus, now: number): Promise<boolean> {
  for (const s of [from, to]) if (!USER_STATUSES.includes(s)) throw new Error(`unknown status ${s}`);
  const r = await one({
    sql: "UPDATE users SET status = :to, status_at = :now WHERE uid = :uid AND status = :from",
    args: { uid, from, to, now },
  });
  return r.rowsAffected === 1;
}

// ── requests and invites (Phase 4a; RULINGS Oct 15 12:46 PM, PLAN.md §12.1) ────────────────
// The form's insert is the one statement a stranger can reach, so it is bounded in SQL: shut
// under SIGNUPS=owner, at most JOIN_PER_HOUR new requests an hour app-wide, at most
// JOIN_PENDING_CAP waiting, none once SEATS people hold places, one open request per address, one
// waiting request per client (join-client.ts; 71724 F2). It never creates a database;
// `invite.mjs --approve` provisions on the Mac (§12.1), and so does the approver's approve
// (approve-request.ts, lane 71775), behind APPROVER_SECRET.

export const JOIN_PER_HOUR = 5;
export const JOIN_PENDING_CAP = 8;
/** Spotify's User Management allows five accounts besides the app's owner (its page, read Dec 19,
 *  2026), so six places: Rem and five friends. */
export const SEATS = 6;
// A request still open (request-states.ts): one per address, whatever step it is at.
const OPEN_SQL = [...OPEN_WAITING, "approved"].map((s) => `'${s}'`).join(", ");
// A request still waiting for Rem or the approver: a client's one at a time (71724 F2).
const WAITING_SQL = OPEN_WAITING.map((s) => `'${s}'`).join(", ");
export const INVITE_TTL_MS = 14 * 86_400_000;
const NAME_MAX = 80;
const NAME_FILLER = "A friend";
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
// Control and format characters (C0, DEL, C1, bidi overrides, line separators): both fields reach
// Rem's terminal through `invite.mjs --list`, so a stranger's escape sequence is never stored.
const UNPRINTABLE = /[\p{Cc}\p{Cf}\u2028\u2029]/gu;

export type JoinRefusal = "closed" | "terms" | "email" | "name" | "duplicate" | "busy" | "waiting" | "full";
export type JoinResult = { ok: true; id: string } | { ok: false; reason: JoinRefusal };

/** `clientKey`: join-client.ts joinClientKey of the request's X-Forwarded-For; null sets no
 *  per-client limit (the app-wide caps still hold). */
export async function createJoinRequest(o: {
  email: string;
  name: string;
  agreed: boolean;
  now: number;
  clientKey?: string | null;
}): Promise<JoinResult> {
  if (signupsMode() !== "invite") return { ok: false, reason: "closed" };
  if (!o.agreed) return { ok: false, reason: "terms" };
  const email = o.email.trim().toLowerCase();
  if (email.length > 254 || !EMAIL_RE.test(email) || email.search(UNPRINTABLE) >= 0) return { ok: false, reason: "email" };
  const name = o.name.replace(UNPRINTABLE, "").trim();
  if (name.length > NAME_MAX) return { ok: false, reason: "name" };
  const args = {
    id: newUid(),
    email,
    name: name || NAME_FILLER,
    now: o.now,
    tv: TERMS_VERSION,
    hour: o.now - 3_600_000,
    perHour: JOIN_PER_HOUR,
    cap: JOIN_PENDING_CAP,
    seats: SEATS,
    ck: o.clientKey ?? null,
  };
  const [state, ins] = await (await appClient()).batch(
    [
      {
        sql: `SELECT (SELECT count(*) FROM users WHERE status <> 'deleted') AS held,
                     (SELECT count(*) FROM requests WHERE status = 'pending') AS pending,
                     (SELECT count(*) FROM requests WHERE created_at > :hour) AS recent,
                     (SELECT count(*) FROM requests WHERE email = :email AND status IN (${OPEN_SQL}, 'claimed')) AS dup,
                     (SELECT count(*) FROM requests WHERE client_key = :ck AND status IN (${WAITING_SQL})) AS mine`,
        args: { hour: args.hour, email, ck: args.ck },
      },
      {
        // The unique index covers pending and approved alone (app-schema.ts v2); NOT EXISTS keeps
        // the approver's steps between them to one request per address too.
        sql: `INSERT INTO requests (id, email, name, status, created_at, status_at, terms_version, client_key)
              SELECT :id, :email, :name, 'pending', :now, :now, :tv, :ck
              WHERE (SELECT count(*) FROM users WHERE status <> 'deleted') < :seats
                AND (SELECT count(*) FROM requests WHERE status = 'pending') < :cap
                AND (SELECT count(*) FROM requests WHERE created_at > :hour) < :perHour
                AND NOT EXISTS (SELECT 1 FROM requests WHERE email = :email AND status IN (${OPEN_SQL}))
                -- A connected friend's address (lane 71737 F7). The unique index covers only open
                -- requests, and a second one, with no uid, would outlive their deletion by 14 days.
                AND NOT EXISTS (SELECT 1 FROM requests WHERE email = :email AND status = 'claimed')
                AND (SELECT count(*) FROM requests WHERE client_key = :ck AND status IN (${WAITING_SQL})) = 0
              ON CONFLICT DO NOTHING`,
        args,
      },
    ],
    "write",
  );
  if (ins.rowsAffected === 1) return { ok: true, id: args.id };
  const s = state.rows[0];
  // The caps before the address: an address that already has an open request gets the refusal a
  // new address would get now, and `duplicate` only where a new one would have been stored, which
  // the form answers as it answers a stored request (71724 F3, lane 71723 finding 1).
  if (Number(s.held) >= SEATS) return { ok: false, reason: "full" };
  // Places are free but the queue is at its cap, or this client's request is already in it: "full"
  // would contradict /join's counter.
  if (Number(s.pending) >= JOIN_PENDING_CAP || Number(s.mine) > 0) return { ok: false, reason: "waiting" };
  if (Number(s.recent) >= JOIN_PER_HOUR) return { ok: false, reason: "busy" };
  if (Number(s.dup) > 0) return { ok: false, reason: "duplicate" };
  return { ok: false, reason: "busy" };
}

/** /join's "N of SEATS spots taken": the places held, counted as the form's insert counts them. A
 *  stranger's page waits on it, so it rides the tick's one 5-second attempt, not the store
 *  fetch's three 15-second ones. [Lane 72094: /join is a redirect to "/" now and "/"'s form shows
 *  no counter, so no page calls this; the tests use it to open the app database.] */
export async function seatsHeld(): Promise<number> {
  const r = await onTickClient((c) => c.execute("SELECT count(*) AS n FROM users WHERE status <> 'deleted'"));
  return Number(r.rows[0].n);
}

export type RequestState = "pending" | "approved" | "claimed" | null;

/** What /join shows the holder of a request cookie: where their request stands and the address it
 *  asked with, so a typo shows before Spotify refuses it (lane 71715 §1.3), nothing else. The id
 *  comes only from a verified request cookie (join/page.tsx), so the address goes back only to the
 *  browser that typed it or the one Rem's join link opened. [Lane 72094: "/" reads it instead
 *  (pending-request.ts readPendingRequest), the id still only from the verified cookie, and shows
 *  the state alone, no address.] */
export async function requestState(id: string): Promise<{ state: Exclude<RequestState, null>; email: string } | null> {
  const r = await one({ sql: "SELECT status, email FROM requests WHERE id = :id", args: { id } });
  const raw = r.rows[0]?.status;
  // The approver's steps before the approval read as waiting; a rejected request as none, as a
  // declined one (deleted) always has, so the form shows again.
  const s = typeof raw === "string" && OPEN_WAITING.includes(raw as RequestStatus) ? "pending" : raw;
  return s === "pending" || s === "approved" || s === "claimed" ? { state: s, email: String(r.rows[0].email) } : null;
}

/** The join link (`/api/join/link?t=…`): the request whose approved invite its token opens, while
 *  the invite is unclaimed and under 14 days old. The database holds only the token's hash. */
export async function requestForJoinToken(tokenHash: string, now: number): Promise<string | null> {
  const r = await one({
    sql: `SELECT r.id FROM requests r JOIN users u ON u.uid = r.uid
          WHERE r.join_hash = :h AND r.status = 'approved' AND u.status = 'invited' AND u.invited_at > :expiry`,
    args: { h: tokenHash, expiry: now - INVITE_TTL_MS },
  });
  return r.rows[0] ? String(r.rows[0].id) : null;
}

/** True when the join link's token belongs to a request already claimed by an account that can
 *  still sign in: the link route then sends its holder to /login instead of a form whose resend
 *  would only count as a duplicate (review of fix/72724-pages). The claim keeps join_hash for this. */
export async function joinTokenClaimed(tokenHash: string): Promise<boolean> {
  const r = await one({
    sql: `SELECT 1 FROM requests r JOIN users u ON u.uid = r.uid
          WHERE r.join_hash = :h AND r.status = 'claimed' AND u.status IN ('active', 'needs_reconnect', 'revoked')`,
    args: { h: tokenHash },
  });
  return r.rows.length > 0;
}

/** The claim (PLAN.md §5.1's compare-and-set, keyed on the request the cookie names): binds this
 *  account_id to that request's `invited` row, once, while it is unclaimed and under 14 days old,
 *  copying the terms the request accepted; and marks the request claimed. Cross-user by design (no
 *  uid yet). Null when there is nothing to claim.
 *  A `deleted` row still holding this account_id (kept five days so a returning sign-in is told
 *  when, deletion.ts step 5) gives it up in the same transaction, and only when the claim below can
 *  land, so a friend Rem invites again after a deletion can sign in at once (71736 F7). */
export async function claimInvite(requestId: string, accountId: string, spotifyId: string, now: number): Promise<UserRow | null> {
  const args = { rid: requestId, aid: accountId, sid: spotifyId, now, expiry: now - INVITE_TTL_MS };
  const [, claimed] = await (await appClient()).batch(
    [
      {
        sql: `UPDATE users SET account_id = NULL
              WHERE account_id = :aid AND status = 'deleted' AND is_admin = 0
                AND EXISTS (SELECT 1 FROM users i JOIN requests r ON r.uid = i.uid
                            WHERE r.id = :rid AND r.status = 'approved' AND i.status = 'invited'
                              AND i.account_id IS NULL AND i.is_admin = 0 AND i.invited_at > :expiry)`,
        args: { aid: accountId, rid: requestId, expiry: now - INVITE_TTL_MS },
      },
      {
        sql: `UPDATE users SET account_id = :aid, spotify_id = :sid, status = 'active', status_at = :now,
                     claimed_at = :now, last_sign_in = :now,
                     terms_version = (SELECT terms_version FROM requests WHERE id = :rid),
                     terms_accepted_at = (SELECT created_at FROM requests WHERE id = :rid)
              WHERE status = 'invited' AND account_id IS NULL AND is_admin = 0 AND invited_at > :expiry
                AND uid = (SELECT uid FROM requests WHERE id = :rid AND status = 'approved')
              RETURNING ${USER_COLS}`,
        args,
      },
      {
        // join_hash stays: requestForJoinToken opens only an approved request, and joinTokenClaimed
        // sends an old link's holder to /login.
        sql: `UPDATE requests SET status = 'claimed', status_at = :now
              WHERE id = :rid AND status = 'approved' AND uid IN (SELECT uid FROM users WHERE account_id = :aid)`,
        args: { now, rid: requestId, aid: accountId },
      },
    ],
    "write",
  );
  return claimed.rows[0] ? toUser(claimed.rows[0]) : null;
}

// ── the approver (lane 71775): the Zenbook's moves on requests, behind APPROVER_SECRET ─────────
// Cross-user by design: each takes a request id or a state, never a uid from a caller, and returns
// only a request's own columns (id, name, email, created_at, status), never a users, token or events
// row (tests/isolation/lane71775-approver-api.test.ts). The states and the legal moves are
// request-states.ts; the approval's provisioning is approve-request.ts.

export type ApproverRequest = { id: string; name: string; email: string; createdAt: number; state: RequestStatus };

/** The requests in one state, oldest first: the approver's GET. */
export async function listRequests(state: RequestStatus): Promise<ApproverRequest[]> {
  const r = await one({
    sql: "SELECT id, name, email, created_at, status FROM requests WHERE status = :s ORDER BY created_at, id LIMIT 200",
    args: { s: state },
  });
  return r.rows.map((x) => ({
    id: String(x.id),
    name: String(x.name),
    email: String(x.email),
    createdAt: Number(x.created_at),
    state: String(x.status) as RequestStatus,
  }));
}

export type RequestMove =
  | { kind: "moved" | "repeat"; state: RequestStatus }
  | { kind: "missing" }
  | { kind: "illegal"; state: string }
  | { kind: "full"; state: RequestStatus };

/** One of the approver's moves other than the approval: a compare-and-set from the status read,
 *  so two passes racing on one request move it once, and the loser decides again on what the row
 *  says now (a repeat, or illegal). */
export async function moveRequest(id: string, action: Exclude<RequestAction, "approve">, now: number): Promise<RequestMove> {
  for (let tries = 0; tries < 3; tries++) {
    const cur = await one({ sql: "SELECT status FROM requests WHERE id = :id", args: { id } });
    if (!cur.rows[0]) return { kind: "missing" };
    const status = String(cur.rows[0].status);
    if (!isRequestState(status)) return { kind: "illegal", state: status };
    const m = nextRequestState(status, action);
    if (m.kind === "repeat") return { kind: "repeat", state: m.to };
    if (m.kind === "illegal") return { kind: "illegal", state: status };
    const r = await one({
      // A decline ends the wait, so the IP code goes with it (/privacy; 71760 F2's client_key).
      sql: `UPDATE requests SET status = :to, status_at = :now,
                   client_key = CASE WHEN :to = 'rejected' THEN NULL ELSE client_key END
            WHERE id = :id AND status = :from`,
      args: { id, from: m.from, to: m.to, now },
    });
    if (r.rowsAffected === 1) return { kind: "moved", state: m.to };
  }
  throw new Error(`request ${id} kept changing under the approver`);
}

/** The approval's read: the request's status, the uid a reservation linked to it, and that users
 *  row's status (null when there is none). */
export async function readApproval(id: string): Promise<{ status: string; uid: string | null; userStatus: string | null } | null> {
  const r = await one({
    sql: "SELECT r.status, r.uid, u.status AS user_status FROM requests r LEFT JOIN users u ON u.uid = r.uid WHERE r.id = :id",
    args: { id },
  });
  const x = r.rows[0];
  if (!x) return null;
  return {
    status: String(x.status),
    uid: x.uid == null ? null : String(x.uid),
    userStatus: x.user_status == null ? null : String(x.user_status),
  };
}

/** The approval's reservation, as `invite.mjs --approve` makes it: links a new uid to the
 *  allowlisted request and inserts its users row as `provisioning` (database `lb-u-<uid>`), in one
 *  transaction, while fewer than SEATS people hold places (counted in the same statement). "full"
 *  when they do; "moved" when the request is no longer allowlisted or already holds a uid. */
export async function reserveApproval(
  id: string,
  now: number,
): Promise<{ kind: "reserved"; uid: string } | { kind: "full" } | { kind: "moved" }> {
  const uid = newUid();
  const [held, link, ins] = await (await appClient()).batch(
    [
      "SELECT count(*) AS n FROM users WHERE status <> 'deleted'",
      {
        sql: `UPDATE requests SET uid = :uid
              WHERE id = :rid AND status = 'allowlisted' AND uid IS NULL
                AND (SELECT count(*) FROM users WHERE status <> 'deleted') < :seats`,
        args: { uid, rid: id, seats: SEATS },
      },
      {
        sql: `INSERT INTO users (uid, account_id, spotify_id, db_name, status, status_at, is_admin, session_epoch, invited_at)
              SELECT :uid, NULL, :sid, :db, 'provisioning', :now, 0, 0, :now
              WHERE EXISTS (SELECT 1 FROM requests WHERE id = :rid AND uid = :uid)`,
        args: { uid, rid: id, sid: `invite:${id}`, db: `lb-u-${uid}`, now },
      },
    ],
    "write",
  );
  if (link.rowsAffected === 1 && ins.rowsAffected === 1) return { kind: "reserved", uid };
  return { kind: Number(held.rows[0].n) >= SEATS ? "full" : "moved" };
}

/** The approval's last step, once `lb-u-<uid>` holds today's schema and its owner: the users row
 *  `invited` and the request `approved`, in one transaction; /join then shows Connect. No join
  link: the friend's own browser holds the request cookie, so join_hash stays NULL
 *  (`invite.mjs --approve` on the request mints one if another browser needs it) [lane 71796, A6:
 *  so does "Copy link" on /admin/requests, setJoinHash]. */
export async function finishApproval(id: string, uid: string, now: number): Promise<boolean> {
  const [, done] = await (await appClient()).batch(
    [
      { sql: "UPDATE users SET status = 'invited', status_at = :now WHERE uid = :uid AND status = 'provisioning'", args: { uid, now } },
      {
        sql: `UPDATE requests SET status = 'approved', status_at = :now, client_key = NULL
              WHERE id = :rid AND uid = :uid AND status = 'allowlisted'
                AND EXISTS (SELECT 1 FROM users WHERE uid = :uid AND status = 'invited')`,
        args: { uid, rid: id, now },
      },
    ],
    "write",
  );
  return done.rowsAffected === 1;
}

/** A join link for an approved, unclaimed request (lane 71796, A6): stores the token's hash, replacing
 *  any earlier link's, so only the newest link works. False when the request is not approved. */
export async function setJoinHash(id: string, tokenHash: string, now: number): Promise<boolean> {
  const r = await one({
    sql: `UPDATE requests SET join_hash = :h WHERE id = :id AND status = 'approved'
            AND EXISTS (SELECT 1 FROM users u WHERE u.uid = requests.uid AND u.status = 'invited' AND u.invited_at > :expiry)`,
    args: { id, h: tokenHash, expiry: now - INVITE_TTL_MS },
  });
  return r.rowsAffected === 1;
}

/** Log out (RULINGS Oct 15 1:33 PM): every browser signed out (session_epoch + 1, so every cookie
 *  fails the identity read at its next request) and capture stopped (the token row gone, so the
 *  tick's step for this user makes no Spotify call until a sign-in writes a new one). Nothing
 *  else of the user's is touched, and the admin's data no more than anyone's. */
export async function endSessionsAndCapture(uid: Uid): Promise<void> {
  await (await appClient()).batch(
    [
      { sql: "UPDATE users SET session_epoch = session_epoch + 1 WHERE uid = :uid", args: { uid } },
      { sql: "DELETE FROM user_tokens WHERE uid = :uid", args: { uid } },
    ],
    "write",
  );
}

// ── the health check (PLAN.md §7.10, Phase 4a) ──────────────────────────────────────────────

/** The health check's read of the app database: events not yet reported, by code, marked
 *  reported in the same batch so each e-mails once; the users stuck in a state someone must act on
  *  (counts, friends only for the reconnect, backoff, capture and removed clocks); and `daily_at`.
 *  The capture clock (finding 71806-F1) watches the outcome, whatever stopped the steps: an active
 *  friend who holds a token (Log out deletes it) and is not paused, with no successful step for
 *  two hours, timed from their activation when they never had one. */
export async function readHealth(now: number): Promise<{
  app: AppHealth;
  dailyAt: number | null;
  pingers: { zenbook: number | null; ext: number | null };
  telemetryDownSince: number | null;
  failedChores: string[];
}> {
  const args = { day: now - 24 * 3_600_000, six: now - 6 * 3_600_000, two: now - 2 * 3_600_000, week: now - 7 * 24 * 3_600_000 };
  const [ev, , st] = await (await appClient()).batch(
    [
      "SELECT code, count(*) AS n FROM events WHERE alarmed = 0 GROUP BY code",
      "UPDATE events SET alarmed = 1 WHERE alarmed = 0",
      {
        sql: `SELECT
                (SELECT count(*) FROM users WHERE status IN ('revoked', 'deleting') AND status_at < :day) AS stuck,
                (SELECT count(*) FROM users WHERE is_admin = 0 AND status = 'needs_reconnect' AND status_at < :six) AS reconnect,
                (SELECT count(*) FROM sync_state s JOIN users u ON u.uid = s.uid
                   WHERE u.is_admin = 0 AND u.status = 'active' AND s.state IN ('backoff', 'paused')
                     AND COALESCE(s.last_ok_at, 0) < :six) AS backoff,
                (SELECT count(*) FROM users u JOIN user_tokens t ON t.uid = u.uid
                   LEFT JOIN sync_state s ON s.uid = u.uid
                   WHERE u.is_admin = 0 AND u.status = 'active' AND COALESCE(s.state, '') <> 'paused'
                     AND COALESCE(s.last_ok_at, u.status_at) < :two) AS friend_capture,
                (SELECT count(*) FROM users WHERE is_admin = 0 AND status = 'removed' AND status_at < :week) AS removed,
                (SELECT value FROM app_meta WHERE key = 'daily_at') AS daily_at,
                (SELECT value FROM app_meta WHERE key = 'tick_at:zenbook') AS tick_zenbook,
                (SELECT value FROM app_meta WHERE key = 'tick_at:ext') AS tick_ext,
                (SELECT value FROM app_meta WHERE key = 'telemetry_down_since') AS telemetry_down_since,
                (SELECT value FROM app_meta WHERE key = 'daily_failed') AS daily_failed`,
        args,
      },
    ],
    "write",
  );
  const x = st.rows[0];
  return {
    app: {
      events: Object.fromEntries(ev.rows.map((r) => [String(r.code), Number(r.n)])),
      stuckDeletions: Number(x.stuck),
      reconnect: Number(x.reconnect),
      backoff: Number(x.backoff),
      friendCapture: Number(x.friend_capture),
      removed: Number(x.removed),
    },
    dailyAt: x.daily_at == null ? null : Number(x.daily_at),
    pingers: { zenbook: numOrNull(x.tick_zenbook), ext: numOrNull(x.tick_ext) },
    telemetryDownSince: x.telemetry_down_since == null ? null : Number(x.telemetry_down_since),
    failedChores: x.daily_failed == null ? [] : String(x.daily_failed).split(",").filter(Boolean),
  };
}

/** How many events of one code name this uid: the planted probe's reply (one more after it ran). */
export async function countEvents(uid: string, code: string): Promise<number> {
  const r = await one({ sql: "SELECT count(*) AS n FROM events WHERE uid = :uid AND code = :code", args: { uid, code } });
  return Number(r.rows[0].n);
}

/** The record of a red verdict the health check answered (time and reasons): what lanes 28 and 29
 *  read to prove the planted probe's alarm went out. Pruned after 30 days by the daily sweeps. */
export async function recordHealthRed(now: number, reasons: string[]): Promise<void> {
  await setAppMeta(`health_red:${now}`, reasons.join(","));
}

// ── the daily chores Phase 4a adds (PLAN.md §7.11 as RULINGS change it) ─────────────────────
// No dormant move and no twelve-month deletion (Oct 15 12:26 PM). Cross-user by design: they read
// uids and times, never data, and each uid they name goes to the deletion job, which refuses the
// admin itself.

export type DailyCandidates = {
  deleting: string[];
  revokedDue: string[];
  /** Due, but Rem holds them (`user.mjs --hold`, app_meta `deletion_hold:<uid>`): not deleted (71736 F2). */
  revokedHeld: string[];
  /** Due, but another user (or the admin) also got invalid_grant within the window of this one's
   *  first failure, or a `grant-wide` event fell in it: the same app-wide event (§5.4 step 3),
   *  however the failures were ordered, so these are unscheduled rather than deleted. */
  revokedWide: string[];
  invitesExpired: string[];
  grantWideRecent: number;
  /** Friends whose deletion finished; their `deleted` row is kept five days, and each daily run
   *  purges what a request or task in flight left behind them (daily-4a.ts). */
  departed: string[];
};

export async function dailyCandidates(
  now: number,
  o: { revokedAfterMs: number; grantWideHoldMs: number; grantWindowMs: number },
): Promise<DailyCandidates> {
  const [del, rev, inv, wide, gone] = await (await appClient()).batch(
    [
      "SELECT uid FROM users WHERE status = 'deleting' AND is_admin = 0 ORDER BY uid",
      {
        sql: `SELECT u.uid, EXISTS (SELECT 1 FROM events e
                                    WHERE e.at BETWEEN u.status_at - :window AND u.status_at + :window
                                      AND (e.code = 'grant-wide' OR (e.code = 'invalid-grant' AND e.uid <> u.uid))) AS wide,
                     EXISTS (SELECT 1 FROM app_meta h WHERE h.key = :hold || u.uid) AS held
              FROM users u WHERE u.status = 'revoked' AND u.is_admin = 0 AND u.status_at <= :revoked ORDER BY u.uid`,
        args: { window: o.grantWindowMs, revoked: now - o.revokedAfterMs, hold: DELETION_HOLD_PREFIX },
      },
      {
        sql: `SELECT uid FROM users WHERE status IN ('provisioning', 'invited') AND account_id IS NULL AND is_admin = 0
                AND invited_at <= :invites ORDER BY uid`,
        args: { invites: now - INVITE_TTL_MS },
      },
      { sql: "SELECT count(*) AS n FROM events WHERE code = 'grant-wide' AND at >= :wide", args: { wide: now - o.grantWideHoldMs } },
      "SELECT uid FROM users WHERE status = 'deleted' AND is_admin = 0 ORDER BY uid",
    ],
    "read",
  );
  const uids = (r: ResultSet) => r.rows.map((x) => String(x.uid));
  return {
    deleting: uids(del),
    revokedDue: rev.rows.filter((x) => Number(x.wide) === 0 && Number(x.held) === 0).map((x) => String(x.uid)),
    revokedHeld: rev.rows.filter((x) => Number(x.wide) === 0 && Number(x.held) !== 0).map((x) => String(x.uid)),
    revokedWide: rev.rows.filter((x) => Number(x.wide) !== 0).map((x) => String(x.uid)),
    invitesExpired: uids(inv),
    grantWideRecent: Number(wide.rows[0].n),
    departed: uids(gone),
  };
}

/** The sweeps, one write batch: `deleted` rows older than `deletedRowTtlMs`; token and queue rows (and refresh
 *  locks) whose uid has no users row (security R3); requests still pending after 14 days (they hold
 *  an e-mail), and the approver's rejected ones once as old, which a decline used to delete at once
 *  (lane 71775); the health check's red records past 30 days; events whose uid has no users row once the
 *  health check has alarmed them (lane 71737 F2: a deleted friend's uid outlived the account; the
 *  `deleted` event goes after the row's last day, the alarm first); the tick lease's `lease` and
 *  `lease-store` events past 30 days, which name a live user and are written alarmed, so the
 *  orphan rule never reached them (lane 71727 row 2). Counts per sweep. */
export async function dailySweeps(now: number, deletedRowTtlMs: number): Promise<Record<string, number>> {
  const names = ["deletedRows", "orphanTokens", "orphanQueue", "orphanLocks", "pendingRequests", "healthRecords", "orphanEvents", "leaseEvents"];
  const rs = await (await appClient()).batch(
    [
      { sql: "DELETE FROM users WHERE status = 'deleted' AND is_admin = 0 AND status_at <= :deleted", args: { deleted: now - deletedRowTtlMs } },
      "DELETE FROM user_tokens WHERE uid NOT IN (SELECT uid FROM users)",
      "DELETE FROM sync_state WHERE uid NOT IN (SELECT uid FROM users)",
      `DELETE FROM app_meta WHERE key LIKE 'lock:spotify_refresh:%'
         AND substr(key, length('lock:spotify_refresh:') + 1) NOT IN (SELECT uid FROM users)`,
      {
        sql: "DELETE FROM requests WHERE status IN ('pending', 'rejected') AND created_at <= :pending",
        args: { pending: now - INVITE_TTL_MS },
      },
      { sql: "DELETE FROM app_meta WHERE key LIKE 'health_red:%' AND key < :reds", args: { reds: `health_red:${now - 30 * 86_400_000}` } },
      "DELETE FROM events WHERE alarmed = 1 AND uid IS NOT NULL AND uid NOT IN (SELECT uid FROM users)",
      { sql: "DELETE FROM events WHERE code IN ('lease', 'lease-store') AND at <= :leases", args: { leases: now - 30 * 86_400_000 } },
    ],
    "write",
  );
  return Object.fromEntries(names.map((n, i) => [n, rs[i].rowsAffected]));
}

/** The user databases the budget's daily reading asks Turso about (lane 71738 row 6): each
 *  users row's uid and database name but a finished deletion's. Cross-user by design: names
 *  for a usage count, never a user's data. */
export async function usageDatabases(): Promise<{ uid: string; dbName: string }[]> {
  const r = await one("SELECT uid, db_name FROM users WHERE status <> 'deleted' ORDER BY is_admin DESC, uid");
  return r.rows.map((x) => ({ uid: String(x.uid), dbName: String(x.db_name) }));
}

// ── the deletion job's statements (Phase 4a, PLAN.md §12.3) ────────────────────────────────
// deletion.ts holds them as data, so `user.mjs --remove` on the Mac runs the very same SQL; the
// runtime runs them here, and only them.

const LISTED_DELETION_SQL = new Set<string>(Object.values(DELETION_SQL));

/** One write batch of deletion.ts's statements; anything else is refused before it is sent. */
export async function execDeletionStatements(stmts: DeletionStmt[]): Promise<DeletionExecResult[]> {
  for (const st of stmts) if (!LISTED_DELETION_SQL.has(st.sql)) throw new Error("app-db: not a deletion statement");
  const rs = await (await appClient()).batch(stmts, "write");
  return rs.map((r) => ({ rows: r.rows as unknown as Record<string, unknown>[], rowsAffected: r.rowsAffected }));
}

// ── user_tokens ─────────────────────────────────────────────────────────────────────────
// A token row may be written only while its owner is live, and a refresh writes only over the
// blob it read (PLAN.md §5.2): a write landing after the deletion job's first step stores
// nothing (security R3), and a refresh that read the old grant before a sign-in cannot
// overwrite the new one (security R4).

// PLAN.md's list minus `dormant` (RULINGS Oct 15 12:26 PM).
const LIVE = `EXISTS (SELECT 1 FROM users WHERE uid = :uid AND status IN ('active', 'needs_reconnect', 'revoked'))`;

export type TokenRow = { blob: string; expiresAt: number; grantedAt: number };

export async function readTokenRow(uid: string): Promise<TokenRow | null> {
  const r = await one({ sql: "SELECT blob, expires_at, granted_at FROM user_tokens WHERE uid = :uid", args: { uid } });
  const x = r.rows[0];
  return x ? { blob: String(x.blob), expiresAt: Number(x.expires_at), grantedAt: Number(x.granted_at) } : null;
}

/** A sign-in's write: insert or replace, only while the user is live. True when it landed. */
export async function writeSignInTokens(uid: string, row: TokenRow): Promise<boolean> {
  const r = await one({
    sql: `INSERT INTO user_tokens (uid, blob, expires_at, granted_at)
          SELECT :uid, :blob, :exp, :granted WHERE ${LIVE}
          ON CONFLICT(uid) DO UPDATE SET blob = excluded.blob, expires_at = excluded.expires_at,
                                         granted_at = excluded.granted_at`,
    args: { uid, blob: row.blob, exp: row.expiresAt, granted: row.grantedAt },
  });
  return r.rowsAffected === 1;
}

/** The runtime's copy of a plaintext row (PLAN.md §11.4 step 3): only where no row exists. */
export async function insertTokensIfAbsent(uid: string, row: TokenRow): Promise<boolean> {
  const r = await one({
    sql: `INSERT INTO user_tokens (uid, blob, expires_at, granted_at)
          SELECT :uid, :blob, :exp, :granted WHERE ${LIVE}
          ON CONFLICT(uid) DO NOTHING`,
    args: { uid, blob: row.blob, exp: row.expiresAt, granted: row.grantedAt },
  });
  return r.rowsAffected === 1;
}

/** A refresh's write, only over the blob it read. `granted_at` moves only when the refresh
 *  token changed (Spotify's six-month clock runs from the grant). False: the row moved on. */
export async function updateTokensIfUnchanged(
  uid: string,
  readBlob: string,
  next: { blob: string; expiresAt: number; rotated: boolean; now: number },
): Promise<boolean> {
  const r = await one({
    sql: `UPDATE user_tokens SET blob = :blob, expires_at = :exp,
                 granted_at = CASE WHEN :rotated = 1 THEN :now ELSE granted_at END
          WHERE uid = :uid AND blob = :read`,
    args: { uid, read: readBlob, blob: next.blob, exp: next.expiresAt, rotated: next.rotated ? 1 : 0, now: next.now },
  });
  return r.rowsAffected === 1;
}

/** Clear only the row that was read, so a dead grant's clear cannot take a newer sign-in's. */
export async function deleteTokensIfUnchanged(uid: string, readBlob: string): Promise<void> {
  await one({ sql: "DELETE FROM user_tokens WHERE uid = :uid AND blob = :read", args: { uid, read: readBlob } });
}

/** Log out's clear: the user's row, whatever it holds. A refresh in flight then lands nothing
 *  (its write names the blob it read), and only a new sign-in writes a row again. */
export async function deleteTokens(uid: string): Promise<void> {
  await one({ sql: "DELETE FROM user_tokens WHERE uid = :uid", args: { uid } });
}

/** Token rows by the key id their blob names (the text before its first dot, '' when it has
 *  none): how far a key rotation has got (PLAN.md §5.3, 71736 F5). Cross-user by design: key ids
 *  and counts, never a blob. */
export async function countTokenBlobsByKey(): Promise<Record<string, number>> {
  const r = await one("SELECT substr(blob, 1, instr(blob, '.') - 1) AS k, count(*) AS n FROM user_tokens GROUP BY k");
  return Object.fromEntries(r.rows.map((x) => [String(x.k), Number(x.n)]));
}

/** The uids whose blob is not under this key: the rotation chore's list (token-rekey.ts). */
export async function tokenUidsOffKey(keyId: string): Promise<string[]> {
  const r = await one({
    sql: "SELECT uid FROM user_tokens WHERE substr(blob, 1, length(:p)) <> :p ORDER BY uid",
    args: { p: `${keyId}.` },
  });
  return r.rows.map((x) => String(x.uid));
}

/** The rotation chore's write: the same tokens under the first key, only over the blob it read;
 *  `expires_at` and `granted_at` stay. False: a refresh, a sign-in or a clear moved the row on. */
export async function rekeyTokensIfUnchanged(uid: string, readBlob: string, blob: string): Promise<boolean> {
  const r = await one({
    sql: "UPDATE user_tokens SET blob = :blob WHERE uid = :uid AND blob = :read",
    args: { uid, read: readBlob, blob },
  });
  return r.rowsAffected === 1;
}

// ── app_meta: the listed global keys only (T6) ──────────────────────────────────────────

const GLOBAL_KEYS = [
  /^schema_version$/,
  /^min_reader$/,
  /^cooldown:[a-z-]+$/,
  /^played_at_convention$/,
  /^lock:spotify_refresh:[a-z2-7]{12}$/,
  /^tick_at$/,
  /^claim_at$/, // the last tick whose claim answered; the open tab's fallback reads it (sync/tick.ts)
  /^tick_at:(zenbook|ext)$/, // each pinger's last call of the tick, refused or not (stampTick, §7.10)
  /^daily_at$/,
  /^daily_failed$/, // the last daily run's failed chores, comma-separated, empty when none (71806-F4)
  /^lock:daily$/,
  /^worker_at$/, // the Zenbook tick worker's last claim that answered; the route's standby reads it (sync/handoff.ts)
  /^friends_linking$/, // FRIENDS_LINKING as Vercel's route last saw it, `on:<ms>` or `off:<ms>` (`off:<ms>:<ms delivery stopped>` over a stale on); the worker's claim and the friend sweep read it (stampFriendsLinking)
  /^budget_mode$/, // the app-wide budget mode the daily chores record (src/lib/budget/, CAPACITY §6)
  /^sentinel:v[0-9]+$/, // one encrypted sentinel per TOKEN_KEYS key (§5.3)
  /^token_copy:[a-z2-7]{12}$/, // the runtime's copy of a plaintext token row ran (§11.4 step 3)
  /^health_red:[0-9]{13}$/, // each red verdict the health check answered, with its reasons (§7.10)
  /^telemetry_down_since$/, // the first health check whose meter read failed, since the last that answered (71806-F3)
  /^deleted_telemetry:[a-z2-7]{12}$/, // the deletion job's telemetry step ran (deletion.ts)
  /^player_day$/, // the daily chores' last player-bucket reading (player-day.ts)
  /^player_day_bar$/, // the most player calls a day has run without a 429 (player-day.ts)
];
function listed(key: string): string {
  if (!GLOBAL_KEYS.some((re) => re.test(key))) throw new Error(`app_meta: ${key} is not a listed key`);
  return key;
}

export async function getAppMeta(key: string): Promise<string | null> {
  const r = await one({ sql: "SELECT value FROM app_meta WHERE key = :k", args: { k: listed(key) } });
  return r.rows[0]?.value == null ? null : String(r.rows[0].value);
}

export async function setAppMeta(key: string, value: string): Promise<void> {
  await one({
    sql: "INSERT INTO app_meta (key, value) VALUES (:k, :v) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
    args: { k: listed(key), v: value },
  });
}

export async function deleteAppMeta(key: string): Promise<void> {
  await one({ sql: "DELETE FROM app_meta WHERE key = :k", args: { k: listed(key) } });
}

/** True when this call wrote the key; false when it already had a value. */
export async function setAppMetaIfAbsent(key: string, value: string): Promise<boolean> {
  const r = await one({
    sql: "INSERT INTO app_meta (key, value) VALUES (:k, :v) ON CONFLICT(key) DO NOTHING",
    args: { k: listed(key), v: value },
  });
  return r.rowsAffected === 1;
}

/** A cross-instance lease in app_meta (db.ts acquireLock's compare-and-set): an owner string,
 *  or null while someone else holds it. */
export async function acquireAppLock(name: string, ttlMs: number): Promise<string | null> {
  const now = Date.now();
  const owner = `${now + ttlMs}:${Math.random().toString(36).slice(2, 10)}`;
  // `OR app_meta.value = :owner`: a re-send of this statement (store-fetch retries a timed-out
  // attempt, which may have committed) finds its own token and still answers acquired (audit 71800
  // finding 5).
  const r = await one({
    sql: `INSERT INTO app_meta (key, value) VALUES (:k, :owner)
          ON CONFLICT(key) DO UPDATE SET value = :owner
          WHERE CAST(app_meta.value AS INTEGER) < :now OR app_meta.value = :owner`,
    args: { k: listed(name), owner, now },
  });
  return r.rowsAffected > 0 ? owner : null;
}

export async function releaseAppLock(name: string, owner: string): Promise<void> {
  await one({ sql: "DELETE FROM app_meta WHERE key = :k AND value = :owner", args: { k: listed(name), owner } });
}

// ── events (PLAN.md §6.5) ───────────────────────────────────────────────────────────────

/** An event a person must see: the uid and a code, never data. */
export async function recordAppEvent(code: string, uid: string | null, at = Date.now()): Promise<void> {
  await one({ sql: "INSERT INTO events (at, uid, code) VALUES (:at, :uid, :code)", args: { at, uid, code } });
}

/** A friend who signed in again from `revoked` cancelled the day-4 deletion: their
 *  `deletion-stalled` events go, reported or not, so SECURITY.md's runbook no longer lists them
 *  for `user.mjs --remove` (lane 71712 finding 3). */
export async function clearDeletionStalled(uid: string): Promise<void> {
  await one({ sql: "DELETE FROM events WHERE uid = :uid AND code = 'deletion-stalled'", args: { uid } });
}

/** The tick lease's log (/api/cron/lease, lane 71797): one `lease` row per user whose access token
 *  a lease handed out, and one `lease-store` row with no user when it minted a store token. Written
 *  `alarmed = 1`, so the health check, which reports unreported events, never mails them. One
 *  batch, one round trip. */
export async function recordLeases(at: number, uids: string[], store: boolean): Promise<void> {
  const stmts: InStatement[] = uids.map((uid) => ({
    sql: "INSERT INTO events (at, uid, code, alarmed) VALUES (:at, :uid, 'lease', 1)",
    args: { at, uid },
  }));
  if (store) stmts.push({ sql: "INSERT INTO events (at, uid, code, alarmed) VALUES (:at, NULL, 'lease-store', 1)", args: { at } });
  if (stmts.length) await (await appClient()).batch(stmts, "write");
}

/** Which of `uids` the tick may lease a token for, minted from the users rows read: `active`, and
 *  the admin alone under `SIGNUPS=owner`, the claim's own rule. A removed, revoked or reconnecting
 *  user, or a uid with no row, is absent. */
export async function leasableUids(uids: string[], signups: "owner" | "invite"): Promise<Uid[]> {
  if (uids.length === 0) return [];
  const names = uids.map((_, i) => `:u${i}`);
  const args: Record<string, string> = { signups };
  uids.forEach((u, i) => (args[`u${i}`] = u));
  const r = await one({
    sql: `SELECT u.uid FROM users u WHERE u.uid IN (${names.join(", ")}) AND ${ACTIVE_LEASABLE}`,
    args,
  });
  return r.rows.map((row) => mintUid(String(row.uid)));
}

// ── the sync queue (Phase 3, PLAN.md §7.2, §7.5-7.8) ──────────────────────────────────────
// `sync_state` holds times, counters and leases only (§4.2); what the probe saw lives in each
// user's own database. The statements that read or write every user's row (the claim, the owner
// alarm's read, the tick's view) are cross-user by design: they schedule and never carry data.
//
// The tick's first statements (the owner alarm's read, the stamp, the claim) are also its store
// health check: each request rides one attempt with a 5-second timeout, so a store that does not
// answer ends the tick instead of waiting out the store fetch's three 15-second attempts. The gzip
// pin and the Request rebuild still come from makeStoreFetch; a second attempt is refused before
// it is sent.

export const TICK_STATEMENT_TIMEOUT_MS = 5_000;
const LEASE_MS = 50_000;
const DUE_EARLY_MS = 30_000;
const OK_RECENT_MS = 10 * 60_000;

/** The fetch under one request of a tick statement: one attempt, `timeoutMs` long. */
export function oneAttemptFetch(doFetch: FetchLike = fetch, timeoutMs = TICK_STATEMENT_TIMEOUT_MS): FetchLike {
  let sent = false;
  return (input, init) => {
    if (sent) return Promise.reject(new Error("tick statement: one attempt"));
    sent = true;
    return doFetch(input, { ...init, signal: AbortSignal.timeout(timeoutMs) });
  };
}

async function onTickClient<T>(run: (c: Client) => Promise<T>): Promise<T> {
  const url = appDatabaseUrl();
  // A local file has no network to time out (dev, tests): the process's client serves.
  if (url.startsWith("file:")) return run(await appClient());
  const c = buildClient(url, (input, init) => makeStoreFetch(oneAttemptFetch())(input, init));
  try {
    if (!(g.__lbAppDb?.url === url && g.__lbAppDb.ok)) await ensureAppSchema(c, appliesSteps(url));
    return await run(c);
  } finally {
    c.close();
  }
}

const numOrNull = (v: unknown) => (v == null ? null : Number(v));

export type OwnerAlarmRow = { adminStatus: string | null; adminHasToken: boolean; decryptUsers: number; adminDecrypt: boolean };

/** What the owner alarm answers the Zenbook's caller from (§7.2 step 0, §5.3), read before
 *  anything else: the admin's status and token row, and the users whose token failed to decrypt
 *  since the last tick's stamp (or in the last 10 minutes, before any tick). */
export async function readOwnerAlarm(now: number): Promise<OwnerAlarmRow> {
  const r = await onTickClient((c) =>
    c.execute({
      sql: `SELECT
              (SELECT status FROM users WHERE is_admin = 1 ORDER BY uid LIMIT 1) AS admin_status,
              (SELECT count(*) FROM users u JOIN user_tokens t ON t.uid = u.uid WHERE u.is_admin = 1) AS admin_tokens,
              (SELECT count(DISTINCT e.uid) FROM events e WHERE e.code = 'decrypt' AND e.at >= w.since) AS decrypt_users,
              (SELECT count(*) FROM events e JOIN users u ON u.uid = e.uid
                 WHERE u.is_admin = 1 AND e.code = 'decrypt' AND e.at >= w.since) AS admin_decrypts
            FROM (SELECT COALESCE((SELECT CAST(value AS INTEGER) FROM app_meta WHERE key = 'tick_at'),
                                  :now - 600000) AS since) w`,
      args: { now },
    }),
  );
  const x = r.rows[0];
  return {
    adminStatus: x.admin_status == null ? null : String(x.admin_status),
    adminHasToken: Number(x.admin_tokens) > 0,
    decryptUsers: Number(x.decrypt_users),
    adminDecrypt: Number(x.admin_decrypts) > 0,
  };
}

/** The stamp (§7.2 step 1): true when this call may tick; false when another tick ran within
 *  `windowMs` (45 s from Phase 3, 90 s for the interim pinger, §7.9). Inserted if absent.
 *  `pinger` also stamps `tick_at:<pinger>` in the same batch, whether or not the tick may run,
 *  so the health check sees each pinger reach the app (lane 71784 F6). */
export async function stampTick(now: number, windowMs: number, pinger?: "zenbook" | "ext"): Promise<boolean> {
  const stamp = {
    sql: `INSERT INTO app_meta (key, value) VALUES ('tick_at', :v)
          ON CONFLICT(key) DO UPDATE SET value = excluded.value
          WHERE CAST(app_meta.value AS INTEGER) < :now - :window`,
    args: { v: String(now), now, window: windowMs },
  };
  if (!pinger) return (await onTickClient((c) => c.execute(stamp))).rowsAffected === 1;
  const [r] = await onTickClient((c) =>
    c.batch(
      [
        stamp,
        {
          sql: "INSERT INTO app_meta (key, value) VALUES (:k, :v) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
          args: { k: `tick_at:${pinger}`, v: String(now) },
        },
      ],
      "write",
    ),
  );
  return r.rowsAffected === 1;
}

/** Delivery of held songs runs while the `friends_linking` stamp is `on:<ms>` with <ms> under this old
 *  (and not more than FRIENDS_LINKING_AHEAD_MS ahead): the worker's claim (sync/handoff.ts
 *  friendsLinkingSeen) and the daily sweep's expiry (friendSweeps) read it by this one rule. Every
 *  ping rewrites an on stamp at most a minute old, and the pingers call about once a minute, so a
 *  live on stamp is about 2 minutes old at most; a deployment that writes no stamp (one older than
 *  lane 72716) leaves it to age out, which reads as off. */
export const FRIENDS_LINKING_FRESH_MS = 10 * 60_000;
/** An on stamp this far ahead of the reader's clock still counts (lane 72730): Vercel writes it by its
 *  clock, the Zenbook reads it by its own, and a Zenbook clock a little behind must not read a fresh
 *  stamp as off. Further ahead is a clock gone wrong, and reads as off. */
export const FRIENDS_LINKING_AHEAD_MS = 5 * 60_000;
/** An `off:<ms>` stamp younger than this is not overwritten by an on ping (lane 72730): during a
 *  deploy that turns the switch off, an instance of the old deployment still pinging would write on
 *  back over it. Turning the switch on waits at most this long after the last off ping. */
export const FRIENDS_LINKING_OFF_HOLD_MS = 5 * 60_000;
/** After a resume, every held song has at least this long of running delivery before it can expire,
 *  so the friend's own step gets a chance to deliver it first (lane 72730). */
export const FRIEND_RESUME_GRACE_MS = 86_400_000;

// SQL over the stamp's value `v`: its time (`on:<ms>` or `off:<ms>`, else NULL), and whether delivery
// runs at :now. A missing row or any other value reads as not running.
const stampAt = (v: string) =>
  `(CASE WHEN ${v} GLOB 'on:[0-9]*' THEN CAST(substr(${v}, 4) AS INTEGER) WHEN ${v} GLOB 'off:[0-9]*' THEN CAST(substr(${v}, 5) AS INTEGER) END)`;
const stampLive = (v: string) =>
  `COALESCE(${v} GLOB 'on:[0-9]*' AND ${stampAt(v)} > :now - ${FRIENDS_LINKING_FRESH_MS} AND ${stampAt(v)} < :now + ${FRIENDS_LINKING_AHEAD_MS}, 0)`;
const STAMP = "(SELECT value FROM app_meta WHERE key = 'friends_linking')";
// When delivery stopped, by the stamp `v`, no later than :now (lane 72737): an on stamp's delivery runs
// until it is FRIENDS_LINKING_FRESH_MS old, an off stamp's stopped at its time. NULL for a missing or
// unreadable stamp, which has no time.
const stoppedAt = (v: string) =>
  `(CASE WHEN ${v} GLOB 'on:[0-9]*' THEN min(${stampAt(v)} + ${FRIENDS_LINKING_FRESH_MS}, :now) WHEN ${v} GLOB 'off:[0-9]*' THEN min(${stampAt(v)}, :now) END)`;
// When the pause the stamp `v` is in began (lane 72748): an off stamp written over a stale on one carries
// it as a second time, `off:<ms>:<stopped>`; any other stamp's pause began when delivery stopped.
const pauseBegan = (v: string) =>
  `(CASE WHEN ${v} GLOB 'off:[0-9]*:[0-9]*' THEN min(CAST(substr(${v}, 5 + instr(substr(${v}, 5), ':')) AS INTEGER), :now) ELSE ${stoppedAt(v)} END)`;

/** Vercel's route records FRIENDS_LINKING for the Zenbook worker, which reads it in its claim
 *  (docs/FRIENDS.md §10): on, `on:<now>`, rewritten only when the stored stamp is not on or is over
 *  a minute old, and never over an `off:<ms>` under FRIENDS_LINKING_OFF_HOLD_MS old; off, `off:<now>`,
 *  written only when the stored value is not off already (so it keeps the time delivery stopped). So
 *  a ping writes at most one row a minute while on and none while off, and the worker learns a
 *  change at its next claim after the next ping. Only Vercel calls it (sync/handoff.ts standbyQueue).
 *  Lane 72730: an on write over a stamp that had stopped delivery (off, missing, or on and stale) is a
 *  resume. In the same transaction, every held song's clock (`clock_at`, the start of its 7 days)
 *  moves on by the paused time it lived through, from the stamp's own time (the last on, or the off),
 *  to now; a song sent during the pause starts its 7 days now; and none is left with under
 *  FRIEND_RESUME_GRACE_MS to go. A missing stamp has no time: only the grace applies.
 *  Lane 72737 (review of 72730): the paused time starts when delivery stopped (stoppedAt): for a
 *  stale on stamp that is its time plus FRIENDS_LINKING_FRESH_MS, the last moment the worker still
 *  delivered, not the stamp's time, which credited those 10 minutes twice. An off write over a stale
 *  on stamp moves the held clocks on by the time since delivery stopped, in the same batch, before
 *  `off:<now>` replaces the stamp's time; before, that time was lost and the dead-pinger stretch
 *  counted against the 7 days. And the grace is never longer than the pause it follows (the full
 *  grace only after a missing stamp), so frequent short gaps give back only their own length; before,
 *  each resume topped every held song up to a day, and a gap at least daily kept them held forever.
 *  Lane 72748: that pause is the whole of it: an off write over a stale on stamp writes
 *  `off:<now>:<when delivery stopped>`, and the resume's grace counts from the second time (every other
 *  reader takes the first, as from `off:<ms>`); before, it counted from the off write alone. And under
 *  SIGNUPS=owner, which stops delivery as the switch does, an on ping stamps off. */
export async function stampFriendsLinking(linking: boolean, now: number): Promise<void> {
  const on = linking && signupsMode() === "invite";
  const writesOn = `(${STAMP} IS NULL OR ((${STAMP} NOT GLOB 'on:[0-9]*' OR ${stampAt(STAMP)} < :refresh)
                    AND NOT COALESCE(${STAMP} GLOB 'off:[0-9]*' AND ${stampAt(STAMP)} > :hold, 0)))`;
  const clock = "COALESCE(clock_at, created_at)";
  const pausedFrom = `COALESCE(${stoppedAt(STAMP)}, :now)`;
  const grace = `min(:grace, :now - COALESCE(${pauseBegan(STAMP)}, :now - :grace))`;
  await onTickClient<unknown>((c) =>
    on
      ? c.batch(
          [
            {
              sql: `UPDATE friend_queue
                    SET clock_at = max(${clock} + :now - max(${pausedFrom}, ${clock}), :now - :ttl + ${grace})
                    WHERE status = 'held' AND ${writesOn} AND NOT ${stampLive(STAMP)}`,
              args: { now, refresh: now - 60_000, hold: now - FRIENDS_LINKING_OFF_HOLD_MS, ttl: FRIEND_SONG_TTL_MS, grace: FRIEND_RESUME_GRACE_MS },
            },
            {
              sql: `INSERT INTO app_meta (key, value) VALUES ('friends_linking', :v)
                    ON CONFLICT(key) DO UPDATE SET value = excluded.value
                    WHERE (app_meta.value NOT GLOB 'on:[0-9]*' OR CAST(substr(app_meta.value, 4) AS INTEGER) < :refresh)
                      AND NOT (app_meta.value GLOB 'off:[0-9]*' AND CAST(substr(app_meta.value, 5) AS INTEGER) > :hold)`,
              args: { v: `on:${now}`, refresh: now - 60_000, hold: now - FRIENDS_LINKING_OFF_HOLD_MS },
            },
          ],
          "write",
        )
      : c.batch(
          [
            {
              sql: `UPDATE friend_queue SET clock_at = ${clock} + :now - max(${pausedFrom}, ${clock})
                    WHERE status = 'held' AND ${STAMP} GLOB 'on:[0-9]*' AND NOT ${stampLive(STAMP)}`,
              args: { now },
            },
            {
              sql: `INSERT INTO app_meta (key, value) VALUES ('friends_linking', :v)
                    ON CONFLICT(key) DO UPDATE SET value = CASE
                      WHEN app_meta.value GLOB 'on:[0-9]*' AND NOT ${stampLive("app_meta.value")}
                      THEN excluded.value || ':' || ${stoppedAt("app_meta.value")} ELSE excluded.value END
                    WHERE app_meta.value NOT GLOB 'off:[0-9]*'`,
              args: { v: `off:${now}`, now },
            },
          ],
          "write",
        ),
  );
}

/** The user's own tab pinged /api/sync (`sync_state.tab_at`): the policy harvests a track change at
 *  once while the tab was seen in the last 5 minutes (harvest-policy.ts WATCHED_MS). Written at most
 *  once a minute, so a visible tab's 2-minute timer costs one row a ping. No row, no write: the
 *  claim makes the row. */
export async function stampTab(uid: Uid | string, now: number): Promise<void> {
  await one({
    sql: `UPDATE sync_state SET tab_at = :now WHERE uid = :uid AND (tab_at IS NULL OR tab_at < :fresh)`,
    args: { uid, now, fresh: now - 60_000 },
  });
}

/** The join requests the Zenbook's ping hears about (lane 71796, lane 71780's section 7, A3): `join`
 *  counts the ones waiting on Rem (pending, and allowlist_blocked, where the robot fell back to his
 *  own add), `robot` the ones the approver can move (rem_ok, allowlisted). One scalar read of
 *  `requests`, counts only: no name, e-mail or id. */
export async function countOpenRequests(): Promise<{ join: number; robot: number }> {
  const r = await onTickClient((c) =>
    c.execute(`SELECT coalesce(sum(status IN ('pending', 'allowlist_blocked')), 0) AS j,
                      coalesce(sum(status IN ('rem_ok', 'allowlisted')), 0) AS r
                 FROM requests WHERE status IN ('pending', 'allowlist_blocked', 'rem_ok', 'allowlisted')`),
  );
  return { join: Number(r.rows[0]?.j ?? 0), robot: Number(r.rows[0]?.r ?? 0) };
}

/** A user the claim leased, joined to where their data lives and their token row. */
export type ClaimedUser = {
  uid: Uid;
  dbName: string;
  /** Their Spotify id, refreshed at sign-in: the rescan's owned-playlist filter, so it makes no
   *  `/me` call (§7.7). */
  spotifyId: string;
  isAdmin: boolean;
  blob: string | null;
  expiresAt: number | null;
  state: string;
  nextProbeAt: number;
  nextRescanAt: number | null;
  failures: number;
  /** The last step's error code (`sync_state.last_error`); null after a success. */
  lastError: string | null;
  lastHarvestAt: number | null;
  quotaDay: string | null;
  rpCalls: number;
  /** When their tab last pinged /api/sync (`tab_at`, stampTab); null when never. */
  tabAt: number | null;
  /** `users.last_sign_in`: 30 days without one and a friend drops to the backstop alone
   *  (harvest-policy.ts dormant). */
  lastSignIn: number | null;
};

/** The claim's answer: the leased users and what the tick needs once for everyone. */
export type Claim = {
  users: ClaimedUser[];
  /** Recently-played calls counted toward this quota day, over every user (the brake, §7.5). */
  rpTotal: number;
  /** N for the share: the users the claim can lease. */
  activeUsers: number;
  dailyAt: number | null;
  /** `cooldown:<bucket>` → until (epoch ms). */
  cooldowns: Record<string, number>;
  /** Users whose last success is within 10 minutes, and when it was: a 403 "not registered"
   *  removes a friend only when someone else's calls worked after that friend's previous refusal
   *  (§7.8), whichever tick served them. */
  okRecent: { uid: Uid; at: number }[];
  /** A `cooldown:recently-played` is stored and no user's `last_harvest_at` is at or past it: the
   *  bucket was refused and nothing has landed since, so once it lapses a tick sends one harvest,
   *  not one per pending user (lane 71750, 71735 row 2; PLAN §7.8). */
  rpProbation: boolean;
  /** When Vercel's route last stamped FRIENDS_LINKING on (`friends_linking` = `on:<ms>`); null when
   *  it stamped it off or never stamped it. The Zenbook worker delivers held songs only while this is
   *  fresh (sync/handoff.ts friendsLinkingSeen; docs/FRIENDS.md §10). */
  friendsLinkingAt: number | null;
};

const ACTIVE_LEASABLE = `u.status = 'active' AND (:signups = 'invite' OR u.is_admin = 1)`;
const CLAIMED_COLS = `s.uid, u.db_name, u.spotify_id, u.is_admin, t.blob, t.expires_at, s.state, s.next_probe_at, s.next_rescan_at,
                      s.failures, s.last_error, s.last_harvest_at, s.quota_day, s.rp_calls, s.tab_at, u.last_sign_in`;
const toClaimed = (r: Record<string, unknown>): ClaimedUser => ({
  uid: mintUid(String(r.uid)),
  dbName: String(r.db_name),
  spotifyId: String(r.spotify_id),
  isAdmin: Number(r.is_admin) === 1,
  blob: r.blob == null ? null : String(r.blob),
  expiresAt: numOrNull(r.expires_at),
  state: String(r.state),
  nextProbeAt: Number(r.next_probe_at),
  nextRescanAt: numOrNull(r.next_rescan_at),
  failures: Number(r.failures),
  lastError: r.last_error == null ? null : String(r.last_error),
  lastHarvestAt: numOrNull(r.last_harvest_at),
  quotaDay: r.quota_day == null ? null : String(r.quota_day),
  rpCalls: Number(r.rp_calls),
  tabAt: numOrNull(r.tab_at),
  lastSignIn: numOrNull(r.last_sign_in),
});

type ClaimArgs = { tick: string; now: number; signups: "owner" | "invite"; until: number; day: string; recent: number };
const claimArgs = (o: { tick: string; now: number; signups: "owner" | "invite"; quotaDay?: string }): ClaimArgs => ({
  tick: o.tick,
  now: o.now,
  signups: o.signups,
  until: o.now + LEASE_MS,
  day: o.quotaDay ?? quotaDay(o.now),
  recent: o.now - OK_RECENT_MS,
});

// The tick's view, read in the claim's batch: app-wide scalars and uids, never a user's data.
// Each statement of the claim gets exactly the names its SQL uses: Turso refuses an arg a
// statement does not name, which a local file accepts (docs/GOTCHAS.md, lane 23).
const viewStatements = ({ day, signups, recent }: ClaimArgs): InStatement[] => [
  {
    sql: `SELECT
            (SELECT COALESCE(SUM(rp_calls), 0) FROM sync_state WHERE quota_day = :day) AS rp_total,
            (SELECT count(*) FROM users u WHERE ${ACTIVE_LEASABLE}) AS active_users,
            (SELECT value FROM app_meta WHERE key = 'daily_at') AS daily_at,
            (SELECT value FROM app_meta WHERE key = 'friends_linking') AS friends_linking,
            (SELECT NOT EXISTS (SELECT 1 FROM sync_state h WHERE h.last_harvest_at >= CAST(c.value AS INTEGER))
               FROM app_meta c WHERE c.key = 'cooldown:recently-played') AS rp_probation`,
    args: { day, signups },
  },
  // A range on the primary key, not LIKE, which SQLite cannot serve from it ('cooldown;' is the
  // first key past every 'cooldown:<bucket>'): a search, not a scan of every app_meta row
  // (lane 71738 row 7; health_red:<ms> rows pile up there while health is red).
  "SELECT key, value FROM app_meta WHERE key >= 'cooldown:' AND key < 'cooldown;'",
  { sql: "SELECT uid, last_ok_at FROM sync_state WHERE last_ok_at >= :recent", args: { recent } },
];

function toClaim(leased: ResultSet, [view, cooldowns, ok]: ResultSet[]): Claim {
  const v = view.rows[0];
  return {
    users: leased.rows.map(toClaimed),
    rpTotal: Number(v.rp_total),
    activeUsers: Number(v.active_users),
    dailyAt: numOrNull(v.daily_at),
    cooldowns: Object.fromEntries(cooldowns.rows.map((r) => [String(r.key).slice("cooldown:".length), Number(r.value)])),
    okRecent: ok.rows.map((r) => ({ uid: mintUid(String(r.uid)), at: Number(r.last_ok_at) })),
    rpProbation: Number(v.rp_probation) === 1,
    friendsLinkingAt: friendsLinkingAt(v.friends_linking),
  };
}

/** `on:<ms>` → the ms; `off`, no row or anything else → null. */
function friendsLinkingAt(v: unknown): number | null {
  const m = typeof v === "string" ? /^on:([0-9]{1,15})$/.exec(v) : null;
  return m ? Number(m[1]) : null;
}

/** The claim (§7.2 step 2, security R2): one write batch, one round trip. Gives every active user
 *  without a queue row one, due now; leases every due `active` user (only the admin under
 *  `SIGNUPS=owner`) for 50 s; returns them joined to `db_name` and their token row; and reads the
 *  tick's view. A leased user is not due, so two ticks, or a tick and an open tab, never work on
 *  one user at once. */
export async function claimDueUsers(o: {
  tick: string;
  now: number;
  signups: "owner" | "invite";
  quotaDay?: string;
  /** The route's standby while the Zenbook's worker lives (sync/handoff.ts): only users due at
   *  least this long ago, the ones the worker has not served. */
  overdueMs?: number;
}): Promise<Claim> {
  const args = claimArgs(o);
  const { tick, now, signups, until } = args;
  const due = o.overdueMs === undefined ? now + DUE_EARLY_MS : now - o.overdueMs;
  const rs = await onTickClient((c) =>
    c.batch(
      [
        {
          sql: `INSERT INTO sync_state (uid, state, next_probe_at)
                SELECT u.uid, 'idle', :now FROM users u
                WHERE ${ACTIVE_LEASABLE} AND NOT EXISTS (SELECT 1 FROM sync_state s WHERE s.uid = u.uid)`,
          args: { now, signups },
        },
        {
          sql: `UPDATE sync_state SET lease_owner = :tick, lease_until = :until
                WHERE uid IN (SELECT s.uid FROM sync_state s JOIN users u ON u.uid = s.uid
                              WHERE ${ACTIVE_LEASABLE} AND s.state <> 'paused' AND s.next_probe_at <= :due
                                AND (s.lease_until IS NULL OR s.lease_until < :now))`,
          args: { tick, until, signups, due, now },
        },
        {
          sql: `SELECT ${CLAIMED_COLS} FROM sync_state s JOIN users u ON u.uid = s.uid
                LEFT JOIN user_tokens t ON t.uid = s.uid
                WHERE s.lease_owner = :tick AND s.lease_until = :until`,
          args: { tick, until },
        },
        ...viewStatements(args),
      ],
      "write",
    ),
  );
  return toClaim(rs[2], rs.slice(3));
}

/** One user's claim, for the open app (§7.6): the same lease, so an open tab and the cron never
 *  harvest one user at once, and the same view. `dueOnly` for the tab's own timer, which makes a
 *  user due only when no tick's claim has answered in 5 minutes (`claim_at`, sync/tick.ts); a
 *  load or a return to the tab leases whether or not they are due. `users` is empty when the user
 *  is leased, paused, not due, or not `active` (or not the admin under `SIGNUPS=owner`). */
export async function claimUser(o: {
  uid: Uid;
  tick: string;
  now: number;
  dueOnly: boolean;
  signups: "owner" | "invite";
}): Promise<Claim> {
  const args = claimArgs(o);
  const { tick, now, signups, until } = args;
  const uid = o.uid;
  const due = o.dueOnly ? now + DUE_EARLY_MS : null;
  const live = `EXISTS (SELECT 1 FROM users u WHERE u.uid = :uid AND ${ACTIVE_LEASABLE})`;
  const rs = await (await appClient()).batch(
    [
      {
        sql: `INSERT INTO sync_state (uid, state, next_probe_at) SELECT :uid, 'idle', :now WHERE ${live}
              ON CONFLICT(uid) DO NOTHING`,
        args: { uid, now, signups },
      },
      {
        sql: `UPDATE sync_state SET lease_owner = :tick, lease_until = :until
              WHERE uid = :uid AND state <> 'paused' AND (lease_until IS NULL OR lease_until < :now)
                AND (:due IS NULL OR next_probe_at <= :due) AND ${live}`,
        args: { tick, until, uid, now, due, signups },
      },
      {
        sql: `SELECT ${CLAIMED_COLS} FROM sync_state s JOIN users u ON u.uid = s.uid
              LEFT JOIN user_tokens t ON t.uid = s.uid
              WHERE s.uid = :uid AND s.lease_owner = :tick AND s.lease_until = :until`,
        args: { uid, tick, until },
      },
      ...viewStatements(args),
    ],
    "write",
  );
  return toClaim(rs[2], rs.slice(3));
}

/** What a step's release writes: the next due time and the outcome's counters. Null keeps the
 *  stored value (a step that harvested nothing keeps `last_harvest_at`). */
export type Release = {
  state: "active" | "idle" | "backoff";
  nextProbeAt: number;
  failures: number;
  lastError: string | null;
  lastOkAt: number | null;
  lastHarvestAt: number | null;
  /** Write the rest and leave the lease to run out: a step abandoned at its deadline is still
   *  running, so no other step may take the user before its 50 s end (71739 finding 2). */
  keepLease?: boolean;
};

/** Release by compare-and-set on the lease owner (§7.2 step 3): a step that outlived its lease
 *  writes nothing, whether or not another tick has taken the user since. True when it landed.
 *  A `paused` row stays paused: the restore runbook's pause (§12.5) outlives a step in flight. */
export async function releaseLease(uid: Uid | string, tick: string, now: number, w: Release): Promise<boolean> {
  const r = await one({
    sql: `UPDATE sync_state SET state = CASE WHEN state = 'paused' THEN state ELSE :state END, next_probe_at = :next, failures = :failures, last_error = :err,
                 last_ok_at = COALESCE(:ok, last_ok_at), last_harvest_at = COALESCE(:harvest, last_harvest_at),
                 lease_owner = CASE WHEN :keep = 1 THEN lease_owner END,
                 lease_until = CASE WHEN :keep = 1 THEN lease_until END
          WHERE uid = :uid AND lease_owner = :tick AND lease_until >= :now`,
    args: {
      uid,
      tick,
      now,
      keep: w.keepLease ? 1 : 0,
      state: w.state,
      next: w.nextProbeAt,
      failures: w.failures,
      err: w.lastError,
      ok: w.lastOkAt,
      harvest: w.lastHarvestAt,
    },
  });
  return r.rowsAffected === 1;
}

/** The brake's counter (§7.5 item 1), awaited before each recently-played or /me call: this
 *  user's calls in the quota day, after this one. A re-sent increment overcounts, the safe side. */
export async function countRpCall(uid: Uid | string, day: string): Promise<number> {
  const r = await one({
    sql: `UPDATE sync_state SET rp_calls = CASE WHEN quota_day = :day THEN rp_calls + 1 ELSE 1 END, quota_day = :day
          WHERE uid = :uid RETURNING rp_calls`,
    args: { uid, day },
  });
  if (!r.rows[0]) throw new Error("countRpCall: no queue row");
  return Number(r.rows[0].rp_calls);
}

/** A bucket's cooldown (`cooldown:<bucket>`, §7.8), only ever extended: a later, shorter ban
 *  never shortens a longer one (audit 2026-08-19, T1.10). Epoch ms, whole. */
export async function extendCooldown(bucket: string, until: number): Promise<void> {
  await one({
    sql: `INSERT INTO app_meta (key, value) VALUES (:k, :v)
          ON CONFLICT(key) DO UPDATE SET value = excluded.value
          WHERE CAST(app_meta.value AS INTEGER) < CAST(excluded.value AS INTEGER)`,
    args: { k: listed(`cooldown:${bucket}`), v: String(Math.floor(until)) },
  });
}

/** Take a due library rescan (§7.7) by moving its due time to `retryAt`, so two ticks never run
 *  one user's rescan at once and a rescan that fails waits for `retryAt`. */
export async function claimRescan(uid: Uid | string, now: number, retryAt: number): Promise<boolean> {
  const r = await one({
    sql: `UPDATE sync_state SET next_rescan_at = :retry
          WHERE uid = :uid AND (next_rescan_at IS NULL OR next_rescan_at <= :now)`,
    args: { uid, now, retry: retryAt },
  });
  return r.rowsAffected === 1;
}

/** The client kick's claim on a library scan (lane 71750, 71735 row 7): the user's queue row made
 *  if missing, as claimUser makes it, then claimRescan's compare-and-set, so the kick and the
 *  cron's rescan never scan one library at once. False while a rescan holds it (or is not due),
 *  or when the user is not leasable. */
export async function claimKickRescan(o: { uid: Uid; now: number; retryAt: number; signups: "owner" | "invite" }): Promise<boolean> {
  const { uid, now, signups } = o;
  const live = `EXISTS (SELECT 1 FROM users u WHERE u.uid = :uid AND ${ACTIVE_LEASABLE})`;
  const rs = await (await appClient()).batch(
    [
      {
        sql: `INSERT INTO sync_state (uid, state, next_probe_at) SELECT :uid, 'idle', :now WHERE ${live}
              ON CONFLICT(uid) DO NOTHING`,
        args: { uid, now, signups },
      },
      {
        sql: `UPDATE sync_state SET next_rescan_at = :retry
              WHERE uid = :uid AND (next_rescan_at IS NULL OR next_rescan_at <= :now)`,
        args: { uid, now, retry: o.retryAt },
      },
    ],
    "write",
  );
  return rs[1].rowsAffected === 1;
}

export async function scheduleRescan(uid: Uid | string, at: number): Promise<void> {
  await one({ sql: "UPDATE sync_state SET next_rescan_at = :at WHERE uid = :uid", args: { uid, at } });
}

/** §5.4 step 1 (Phase 4a): a refresh answered invalid_grant, on the request path or in the tick,
 *  so the user stops, keeping their data: active → needs_reconnect by compare-and-set, and only if
 *  that landed, the queue row's error and an `invalid-grant` event. True when it landed. */
export async function markGrantDead(uid: Uid | string, now: number): Promise<boolean> {
  // changes() is the previous statement's count on this connection: each later statement runs only
  // when the compare-and-set before it moved the row, so a second failure writes nothing.
  const [moved] = await (await appClient()).batch(
    [
      { sql: "UPDATE users SET status = 'needs_reconnect', status_at = :now WHERE uid = :uid AND status = 'active'", args: { uid, now } },
      { sql: "INSERT INTO events (at, uid, code) SELECT :now, :uid, 'invalid-grant' WHERE changes() = 1", args: { uid, now } },
      {
        sql: `INSERT INTO sync_state (uid, state, next_probe_at, last_error) SELECT :uid, 'idle', :now, 'invalid_grant' WHERE changes() = 1
              ON CONFLICT(uid) DO UPDATE SET last_error = 'invalid_grant'`,
        args: { uid, now },
      },
    ],
    "write",
  );
  return moved.rowsAffected === 1;
}

/** §5.4 steps 3-5 at the failure itself, with no second refresh (Rem, Dec 19, 2:58 AM; lane
 *  71808): app-wide, expired or the admin's stays needs_reconnect; a friend's young grant is a
 *  revocation, deleted on day 4 by the daily chores unless they sign in first. Reads granted_at,
 *  so it runs before the token row is discarded. A burst that starts after this verdict still
 *  saves the friend: the daily run unschedules a revocation with another user's failure within
 *  24 hours either side (dailyCandidates' revokedWide). */
export async function decideDeadGrant(uid: Uid | string, now: number): Promise<GrantVerdict> {
  const c = await readGrantCase(uid, now, now - GRANT_WIDE_HOLD_MS);
  const verdict = confirmedDeadGrant({ ...c, nowMs: now });
  if (verdict === "revoked") await markRevoked(uid, now);
  return verdict;
}

/** Log out's verdict for a session whose grant is already dead (Rem, Dec 19, 4:40 AM; lane 71791 For Rem 1 with
 *  lane 71749 F10): decideDeadGrant while the token row still dates the grant, since Log out deletes that row and a
 *  verdict read after it says expired and keeps the account. Only for a user still needs_reconnect, so a verdict the
 *  failure already wrote is not written twice. Null when there was nothing to decide. */
export async function decideDeadGrantAtLogOut(uid: Uid | string, now: number): Promise<GrantVerdict | null> {
  const r = await one({ sql: "SELECT status FROM users WHERE uid = :uid", args: { uid } });
  if (r.rows[0]?.status !== "needs_reconnect") return null;
  return decideDeadGrant(uid, now);
}

/** The request path's and the tick token read's hook (token-core.ts onDeadGrant): stop the user,
 *  then the verdict, only when this failure is the one that stopped them. */
export async function stopDeadGrant(uid: Uid | string, now: number): Promise<void> {
  if (await markGrantDead(uid, now)) await decideDeadGrant(uid, now);
}

/** What §5.4 steps 3-5 decide a dead grant from: whether it is the admin's, when the
 *  stored refresh token was granted (epoch s), and the app-wide picture: users hit by invalid_grant
 *  in the last 24 hours, and `grant-wide` events since `wideSince`. */
export async function readGrantCase(
  uid: Uid | string,
  now: number,
  wideSince: number,
): Promise<{ isAdmin: boolean; grantedAt: number | null; users24h: number; admin24h: boolean; grantWide: number }> {
  const r = await one({
    sql: `SELECT (SELECT is_admin FROM users WHERE uid = :uid) AS is_admin,
                 (SELECT granted_at FROM user_tokens WHERE uid = :uid) AS granted_at,
                 (SELECT count(DISTINCT e.uid) FROM events e WHERE e.code = 'invalid-grant' AND e.at >= :day) AS users24h,
                 (SELECT count(*) FROM events e JOIN users u ON u.uid = e.uid
                    WHERE u.is_admin = 1 AND e.code = 'invalid-grant' AND e.at >= :day) AS admin24h,
                 (SELECT count(*) FROM events WHERE code = 'grant-wide' AND at >= :wide) AS wide`,
    args: { uid, day: now - 24 * 3_600_000, wide: wideSince },
  });
  const x = r.rows[0];
  return {
    isAdmin: Number(x.is_admin) === 1,
    grantedAt: x.granted_at == null ? null : Number(x.granted_at),
    users24h: Number(x.users24h),
    admin24h: Number(x.admin24h) > 0,
    grantWide: Number(x.wide),
  };
}

/** §5.4 step 5: a friend's confirmed revocation. `revoked` keeps the status_at needs_reconnect
 *  stamped at the first failure, so status_at is the day-4 clock; never the admin. An alarm
 *  (`revoked` event) goes to Rem. True when it landed. */
export async function markRevoked(uid: Uid | string, now: number): Promise<boolean> {
  const [r] = await (await appClient()).batch(
    [
      { sql: "UPDATE users SET status = 'revoked' WHERE uid = :uid AND status = 'needs_reconnect' AND is_admin = 0", args: { uid } },
      {
        sql: "INSERT INTO events (at, uid, code) SELECT :now, :uid, 'revoked' WHERE EXISTS (SELECT 1 FROM users WHERE uid = :uid AND status = 'revoked')",
        args: { uid, now },
      },
    ],
    "write",
  );
  return r.rowsAffected === 1;
}

/** The users the daily chores' per-user half runs for (PLAN §7.11; lanes 71738 row 9, 71740 A4):
 *  every user the claim can lease (only the admin under `SIGNUPS=owner`), with the database
 *  their row names. Cross-user by design: uids and database names, never a user's data. */
export async function activeUserDbs(signups: "owner" | "invite"): Promise<{ uid: Uid; dbName: string; isAdmin: boolean }[]> {
  const r = await one({
    sql: `SELECT u.uid, u.db_name, u.is_admin FROM users u WHERE ${ACTIVE_LEASABLE} ORDER BY u.is_admin DESC, u.uid`,
    args: { signups },
  });
  return r.rows.map((x) => ({ uid: mintUid(String(x.uid)), dbName: String(x.db_name), isAdmin: Number(x.is_admin) === 1 }));
}

/** §5.4 step 3: how many users got invalid_grant since `since`, and whether the admin did. */
export async function grantFailuresSince(since: number): Promise<{ users: number; admin: boolean }> {
  const r = await one({
    sql: `SELECT count(DISTINCT e.uid) AS n, COALESCE(MAX(u.is_admin), 0) AS admin
          FROM events e LEFT JOIN users u ON u.uid = e.uid
          WHERE e.code = 'invalid-grant' AND e.at >= :since`,
    args: { since },
  });
  return { users: Number(r.rows[0].n), admin: Number(r.rows[0].admin) === 1 };
}

// ── friends (docs/FRIENDS.md) ─────────────────────────────────────────────────────────────
// Every statement takes the acting user's uid (the gate's) and, where it names another person, is
// written so that a row that does not include the actor changes nothing. Each move of the consent
// rule (src/lib/friends/links.ts linkStep) is one statement whose WHERE clause is that rule.

/** At most this many rows (pending or linked) per person. */
export const FRIEND_CAP = 5;
/** A pending row this old is swept (FRIENDS.md §2). */
export const FRIEND_PENDING_TTL_MS = 14 * 86_400_000;
/** A held song this old is dropped, and a final row this old deleted (§6 step 4). */
export const FRIEND_SONG_TTL_MS = 7 * 86_400_000;
/** A song stuck in `sending` this long was cut off between the claim and Spotify's answer. */
const FRIEND_SENDING_STALE_MS = 10 * 60_000;
/** The send limits (§6 step 1). */
export const FRIEND_SEND_LIMITS = { perHour: 10, perDay: 30, heldPerPair: 20, attempts: 5 } as const;

const pairOf = (a: string, b: string) => (a < b ? { lo: a, hi: b } : { lo: b, hi: a });
const ACTIVE = (uid: string) => `EXISTS (SELECT 1 FROM users WHERE uid = ${uid} AND status = 'active')`;
// The pair (from the queue row's own columns) is linked and both are active.
const QUEUE_ROW_LIVE = `EXISTS (SELECT 1 FROM friend_links l
    WHERE l.lo_uid = min(friend_queue.from_uid, friend_queue.to_uid) AND l.hi_uid = max(friend_queue.from_uid, friend_queue.to_uid)
      AND l.state = 'linked')
  AND ${ACTIVE("friend_queue.from_uid")} AND ${ACTIVE("friend_queue.to_uid")}
  AND NOT EXISTS (SELECT 1 FROM friend_prefs p WHERE p.uid = friend_queue.to_uid AND p.dnd = 1)`;

/** Make (or replace) `uid`'s code: its keyed hash, the name they typed, its expiry. Only for an
 *  active user. Every expired code (anyone's) goes too, as on each redeem, beside the daily sweep. */
export async function setFriendCode(uid: Uid, codeHash: string, name: string, expiresAt: number, now: number): Promise<boolean> {
  const rs = await (await appClient()).batch(
    [
      { sql: "DELETE FROM friend_codes WHERE uid = :uid OR expires_at <= :now", args: { uid, now } },
      {
        sql: `INSERT INTO friend_codes (code_hash, uid, name, expires_at)
              SELECT :hash, :uid, :name, :exp WHERE ${ACTIVE(":uid")}`,
        args: { hash: codeHash, uid, name, exp: expiresAt },
      },
    ],
    "write",
  );
  return rs[1].rowsAffected === 1;
}

export type RedeemResult = { ok: true; other: string } | { ok: false; why: "refused" | "my-cap" };

/** `me` enters a code (FRIENDS.md §2): one pending row with `me` as the asker, and the code gone, in
 *  one transaction; anything else changes nothing. Every refusal about the code's maker is the one
 *  answer "refused", so a stranger learns nothing about them. */
export async function redeemFriendCode(me: Uid, codeHash: string, name: string, checkNo: string, now: number): Promise<RedeemResult> {
  const c = await appClient();
  const mine = await c.execute({
    sql: "SELECT count(*) AS n FROM friend_links WHERE lo_uid = :me OR hi_uid = :me",
    args: { me },
  });
  if (Number(mine.rows[0].n) >= FRIEND_CAP) return { ok: false, why: "my-cap" };
  const rs = await c.batch(
    [
      {
        sql: `INSERT INTO friend_links (lo_uid, hi_uid, state, asker, lo_name, hi_name, check_no, created_at, state_at)
              SELECT min(c.uid, :me), max(c.uid, :me), 'pending', :me,
                     CASE WHEN c.uid < :me THEN c.name ELSE :name END,
                     CASE WHEN c.uid < :me THEN :name ELSE c.name END,
                     :check, :now, :now
              FROM friend_codes c
              WHERE c.code_hash = :hash AND c.expires_at > :now AND c.uid <> :me
                AND ${ACTIVE("c.uid")} AND ${ACTIVE(":me")}
                AND (SELECT count(*) FROM friend_links WHERE lo_uid = c.uid OR hi_uid = c.uid) < :cap
                AND (SELECT count(*) FROM friend_links WHERE lo_uid = :me OR hi_uid = :me) < :cap
              ON CONFLICT (lo_uid, hi_uid) DO NOTHING`,
        args: { me, name, check: checkNo, now, hash: codeHash, cap: FRIEND_CAP },
      },
      {
        sql: `SELECT c.uid FROM friend_codes c
              WHERE c.code_hash = :hash AND EXISTS (SELECT 1 FROM friend_links l
                WHERE l.lo_uid = min(c.uid, :me) AND l.hi_uid = max(c.uid, :me)
                  AND l.asker = :me AND l.state = 'pending' AND l.created_at = :now)`,
        args: { hash: codeHash, me, now },
      },
      {
        sql: `DELETE FROM friend_codes WHERE code_hash = :hash AND EXISTS (SELECT 1 FROM friend_links l
                WHERE l.lo_uid = min(friend_codes.uid, :me) AND l.hi_uid = max(friend_codes.uid, :me)
                  AND l.asker = :me AND l.state = 'pending' AND l.created_at = :now)`,
        args: { hash: codeHash, me, now },
      },
      { sql: "DELETE FROM friend_codes WHERE expires_at <= :now", args: { now } },
    ],
    "write",
  );
  const other = rs[1].rows[0]?.uid;
  return rs[0].rowsAffected === 1 && other != null ? { ok: true, other: String(other) } : { ok: false, why: "refused" };
}

/** Wrong numbers a pending row takes before it is deleted (FRIENDS.md §2). */
export const FRIEND_ACCEPT_TRIES = 3;
export type AcceptResult = "linked" | "wrong" | "dead" | "none";

/** The one who did not ask accepts a pending row by typing the number the asker read out; both must
 *  be active. The number is compared inside the UPDATE; a wrong one counts a try, and the row dies
 *  at FRIEND_ACCEPT_TRIES. "none": no such open request (or someone is not active). */
export async function acceptFriend(me: Uid, other: string, checkNo: string, now: number): Promise<AcceptResult> {
  if (!isUidShape(other) || other === me || typeof checkNo !== "string") return "none";
  const { lo, hi } = pairOf(me, other);
  const mine = "lo_uid = :lo AND hi_uid = :hi AND state = 'pending' AND asker <> :me";
  const rs = await (await appClient()).batch(
    [
      {
        sql: `UPDATE friend_links SET state = 'linked', state_at = :now
              WHERE ${mine} AND check_no = :check AND accept_tries < :max
                AND ${ACTIVE(":lo")} AND ${ACTIVE(":hi")}`,
        args: { now, lo, hi, me, check: checkNo, max: FRIEND_ACCEPT_TRIES },
      },
      { sql: `UPDATE friend_links SET accept_tries = accept_tries + 1 WHERE ${mine} AND check_no <> :check`, args: { lo, hi, me, check: checkNo } },
      { sql: `DELETE FROM friend_links WHERE ${mine} AND accept_tries >= :max`, args: { lo, hi, me, max: FRIEND_ACCEPT_TRIES } },
    ],
    "write",
  );
  if (rs[0].rowsAffected === 1) return "linked";
  if (rs[2].rowsAffected === 1) return "dead";
  return rs[1].rowsAffected === 1 ? "wrong" : "none";
}

/** Decline, cancel or unlink: `me`'s pair with `other` goes. The songs queued between them lose
 *  their content and leave both views at once, but their rows stay a day, so the send limits still
 *  count them (unlinking and linking again does not reset them); the daily sweep deletes them. */
export async function removeFriend(me: Uid, other: string, now: number = Date.now()): Promise<boolean> {
  if (!isUidShape(other) || other === me) return false;
  const { lo, hi } = pairOf(me, other);
  const rs = await (await appClient()).batch(
    [
      { sql: "DELETE FROM friend_links WHERE lo_uid = :lo AND hi_uid = :hi", args: { lo, hi } },
      {
        sql: `UPDATE friend_queue SET uri = '', title = '', artist = '', status = 'dropped', reason = 'unlinked', status_at = :now
              WHERE (from_uid = :me AND to_uid = :other) OR (from_uid = :other AND to_uid = :me)`,
        args: { me, other, now },
      },
    ],
    "write",
  );
  return rs[0].rowsAffected === 1;
}

/** Do not disturb on or off; on drops every song held for `me`, which their senders see. */
export async function setDoNotDisturb(me: Uid, on: boolean, now: number): Promise<void> {
  const stmts: InStatement[] = [
    {
      sql: "INSERT INTO friend_prefs (uid, dnd) VALUES (:uid, :dnd) ON CONFLICT (uid) DO UPDATE SET dnd = excluded.dnd",
      args: { uid: me, dnd: on ? 1 : 0 },
    },
  ];
  if (on) {
    stmts.push({
      sql: "UPDATE friend_queue SET status = 'dropped', reason = 'dnd', status_at = :now WHERE to_uid = :uid AND status = 'held'",
      args: { now, uid: me },
    });
  }
  await (await appClient()).batch(stmts, "write");
}

export type FriendLinkView = {
  other: string;
  state: "pending" | "linked";
  askedByMe: boolean;
  otherName: string;
  myName: string;
  /** Only on a request I made: the number I read out. The one who accepts types it and never sees it. */
  checkNo?: string;
  /** Only on a linked row: false while the friend's account is not active (disabled, reconnecting,
   *  leaving). A pending row says nothing about the other side's account. */
  otherActive?: boolean;
  /** When the friend last compared against my library or playlists; null if never. */
  theyReadAt: number | null;
};
/** A song I sent, as the sender may see it (FRIENDS.md §6): sent, or not delivered and why. Never
 *  whether or when it reached the queue. */
export type SentSong = { id: string; to: string; title: string; artist: string; at: number; state: "sent" | "not-delivered"; reason: string | null };
/** A song sent to me, in full. */
export type ReceivedSong = { id: string; from: string; title: string; artist: string; uri: string; at: number; status: string; reason: string | null; statusAt: number };
export type FriendsView = {
  code: { name: string; expiresAt: number } | null;
  dnd: boolean;
  links: FriendLinkView[];
  sent: SentSong[];
  received: ReceivedSong[];
};

export const EMPTY_FRIENDS_VIEW: FriendsView = { code: null, dnd: false, links: [], sent: [], received: [] };

/** Everything the Friends page shows `me`: their own code, DND, their pairs, the songs they sent and
 *  the songs sent to them. Rows of pairs `me` is not in are never read. Empty unless sign-ups are
 *  open (SIGNUPS=invite), as every other friends path is. */
export async function readFriendsView(me: Uid, now: number = Date.now()): Promise<FriendsView> {
  if (signupsMode() !== "invite") return EMPTY_FRIENDS_VIEW;
  const rs = await (await appClient()).batch(
    [
      { sql: "SELECT name, expires_at FROM friend_codes WHERE uid = :me AND expires_at > :now", args: { me, now } },
      { sql: "SELECT dnd FROM friend_prefs WHERE uid = :me", args: { me } },
      {
        sql: `SELECT l.*, (SELECT status FROM users WHERE uid = CASE WHEN l.lo_uid = :me THEN l.hi_uid ELSE l.lo_uid END) AS other_status
              FROM friend_links l WHERE l.lo_uid = :me OR l.hi_uid = :me ORDER BY l.created_at`,
        args: { me },
      },
      {
        sql: `SELECT id, to_uid, title, artist, status, reason, created_at FROM friend_queue
              WHERE from_uid = :me AND reason IS NOT 'unlinked' ORDER BY created_at DESC LIMIT 30`,
        args: { me },
      },
      {
        sql: `SELECT id, from_uid, title, artist, uri, status, reason, created_at, status_at FROM friend_queue
              WHERE to_uid = :me AND reason IS NOT 'unlinked' ORDER BY created_at DESC LIMIT 30`,
        args: { me },
      },
    ],
    "read",
  );
  const [code, prefs, links, sent, received] = rs;
  return {
    code: code.rows[0] ? { name: String(code.rows[0].name), expiresAt: Number(code.rows[0].expires_at) } : null,
    dnd: Number(prefs.rows[0]?.dnd ?? 0) === 1,
    links: links.rows.map((l) => {
      const iAmLo = String(l.lo_uid) === me;
      const linked = String(l.state) === "linked";
      const askedByMe = String(l.asker) === me;
      return {
        other: String(iAmLo ? l.hi_uid : l.lo_uid),
        state: linked ? "linked" : "pending",
        askedByMe,
        otherName: String(iAmLo ? l.hi_name : l.lo_name),
        myName: String(iAmLo ? l.lo_name : l.hi_name),
        ...(!linked && askedByMe ? { checkNo: String(l.check_no) } : {}),
        ...(linked ? { otherActive: String(l.other_status) === "active" } : {}),
        theyReadAt: num(iAmLo ? l.hi_read_at : l.lo_read_at),
      } satisfies FriendLinkView;
    }),
    sent: sent.rows.map((s) => {
      const final = ["refused", "dropped"].includes(String(s.status));
      return {
        id: String(s.id),
        to: String(s.to_uid),
        title: String(s.title),
        artist: String(s.artist),
        at: Number(s.created_at),
        state: final ? "not-delivered" : "sent",
        reason: final && s.reason != null ? String(s.reason) : null,
      };
    }),
    received: received.rows.map((s) => ({
      id: String(s.id),
      from: String(s.from_uid),
      title: String(s.title),
      artist: String(s.artist),
      uri: String(s.uri),
      at: Number(s.created_at),
      status: String(s.status),
      reason: s.reason == null ? null : String(s.reason),
      statusAt: Number(s.status_at),
    })),
  };
}

/** THE cross-user gate (FRIENDS.md §4): `other`, minted, with the database their row names and the
 *  name they gave me, only while the pair is linked, both are active and sign-ups are open
 *  (SIGNUPS=invite). Null for anything else, before any read of `other`. */
export async function linkedFriend(me: Uid, other: unknown): Promise<{ uid: Uid; dbName: string; name: string } | null> {
  if (signupsMode() !== "invite" || !friendsLinkingOn() || !isUidShape(other) || other === me) return null;
  const { lo, hi } = pairOf(me, other);
  const r = await one({
    sql: `SELECT u.uid, u.db_name, CASE WHEN l.lo_uid = :me THEN l.hi_name ELSE l.lo_name END AS name
          FROM friend_links l JOIN users u ON u.uid = :other
          WHERE l.lo_uid = :lo AND l.hi_uid = :hi AND l.state = 'linked'
            AND u.status = 'active' AND ${ACTIVE(":me")}`,
    args: { me, other, lo, hi },
  });
  const x = r.rows[0];
  return x ? { uid: mintUid(String(x.uid)), dbName: String(x.db_name), name: String(x.name) } : null;
}

/** `me`'s linked, active friends, for the track menu. */
export async function linkedFriends(me: Uid): Promise<{ uid: string; name: string }[]> {
  if (signupsMode() !== "invite" || !friendsLinkingOn()) return [];
  const r = await one({
    sql: `SELECT CASE WHEN l.lo_uid = :me THEN l.hi_uid ELSE l.lo_uid END AS other,
                 CASE WHEN l.lo_uid = :me THEN l.hi_name ELSE l.lo_name END AS name
          FROM friend_links l JOIN users u ON u.uid = CASE WHEN l.lo_uid = :me THEN l.hi_uid ELSE l.lo_uid END
          WHERE (l.lo_uid = :me OR l.hi_uid = :me) AND l.state = 'linked' AND u.status = 'active'
          ORDER BY name`,
    args: { me },
  });
  return r.rows.map((x) => ({ uid: String(x.other), name: String(x.name) }));
}

/** When `me` last read `other`'s data, shown to `other` (the audit its owner can read). */
export async function stampFriendRead(me: Uid, other: Uid, now: number): Promise<void> {
  const { lo, hi } = pairOf(me, other);
  await one({
    sql: `UPDATE friend_links SET lo_read_at = CASE WHEN lo_uid = :me THEN :now ELSE lo_read_at END,
                                  hi_read_at = CASE WHEN hi_uid = :me THEN :now ELSE hi_read_at END
          WHERE lo_uid = :lo AND hi_uid = :hi AND state = 'linked'`,
    args: { me, now, lo, hi },
  });
}

/** Reads of one user's database by all their friends together, per UTC day (FRIENDS.md §4): each
 *  compare or playlist list costs the friend's database a full read, so the count lives here, not
 *  in a per-instance window. */
export const FRIEND_READS_PER_DAY = 40;
const utcDay = (now: number) => new Date(now).toISOString().slice(0, 10);

/** After a read found `target`'s last scan too old to serve (markFriendStale), friends' reads of them
 *  are refused for this long without opening their database (FRIENDS.md §4). */
export const FRIEND_STALE_RECHECK_MS = 5 * 60_000;

/** Why a read of `target` is refused before their database is opened, or null to go on: "spent",
 *  today's FRIEND_READS_PER_DAY are used; "stale", a read found their scan too old within the last
 *  FRIEND_STALE_RECHECK_MS. One read of the app database; it counts nothing. */
export async function friendReadRefusal(target: Uid, now: number): Promise<"spent" | "stale" | null> {
  const r = await one({ sql: "SELECT day, n, stale_at FROM friend_reads WHERE uid = :uid", args: { uid: target } });
  const x = r.rows[0];
  if (!x) return null;
  if (String(x.day) === utcDay(now) && Number(x.n) >= FRIEND_READS_PER_DAY) return "spent";
  if (x.stale_at != null && Number(x.stale_at) > now - FRIEND_STALE_RECHECK_MS) return "stale";
  return null;
}

/** A read found `target`'s last scan too old to serve: record when, leaving today's count as it is. */
export async function markFriendStale(target: Uid, now: number): Promise<void> {
  await one({
    sql: `INSERT INTO friend_reads (uid, day, n, stale_at) VALUES (:uid, :day, 0, :now)
          ON CONFLICT (uid) DO UPDATE SET stale_at = excluded.stale_at,
            n = CASE WHEN friend_reads.day = excluded.day THEN friend_reads.n ELSE 0 END, day = excluded.day`,
    args: { uid: target, day: utcDay(now), now },
  });
}

/** Count one read of `target`'s database today; false (nothing counted) once today's cap is reached. */
export async function takeFriendRead(target: Uid, now: number): Promise<boolean> {
  const r = await one({
    sql: `INSERT INTO friend_reads (uid, day, n) VALUES (:uid, :day, 1)
          ON CONFLICT (uid) DO UPDATE SET n = CASE WHEN friend_reads.day = excluded.day THEN friend_reads.n + 1 ELSE 1 END, day = excluded.day
          WHERE friend_reads.day <> excluded.day OR friend_reads.n < :cap`,
    args: { uid: target, day: utcDay(now), cap: FRIEND_READS_PER_DAY },
  });
  return r.rowsAffected === 1;
}

export type EnqueueRefusal = "not-linked" | "dnd" | "limit" | "held-cap";

/** A song `me` sends to `to`, held (FRIENDS.md §6 step 1): one insert whose WHERE clause is the
 *  link, both users' status, DND and the limits; when it inserts nothing, one read says why. */
export async function enqueueFriendSong(
  me: Uid,
  to: Uid,
  song: { id: string; uri: string; title: string; artist: string },
  now: number,
): Promise<{ ok: true } | { ok: false; why: EnqueueRefusal }> {
  const { lo, hi } = pairOf(me, to);
  const L = FRIEND_SEND_LIMITS;
  const linked = `EXISTS (SELECT 1 FROM friend_links WHERE lo_uid = :lo AND hi_uid = :hi AND state = 'linked')
    AND ${ACTIVE(":me")} AND ${ACTIVE(":to")}`;
  const c = await appClient();
  const ins = await c.execute({
    sql: `INSERT INTO friend_queue (id, from_uid, to_uid, uri, title, artist, status, reason, attempts, created_at, status_at)
          SELECT :id, :me, :to, :uri, :title, :artist, 'held', NULL, 0, :now, :now
          WHERE ${linked}
            AND NOT EXISTS (SELECT 1 FROM friend_prefs WHERE uid = :to AND dnd = 1)
            AND (SELECT count(*) FROM friend_queue WHERE from_uid = :me AND created_at > :hour) < :perHour
            AND (SELECT count(*) FROM friend_queue WHERE from_uid = :me AND created_at > :day) < :perDay
            AND (SELECT count(*) FROM friend_queue WHERE from_uid = :me AND to_uid = :to AND status = 'held') < :held`,
    args: {
      id: song.id, me, to, uri: song.uri, title: song.title, artist: song.artist, now, lo, hi,
      hour: now - 3_600_000, perHour: L.perHour, day: now - 86_400_000, perDay: L.perDay, held: L.heldPerPair,
    },
  });
  if (ins.rowsAffected === 1) return { ok: true };
  const why = await c.execute({
    sql: `SELECT (${linked}) AS linked,
                 EXISTS (SELECT 1 FROM friend_prefs WHERE uid = :to AND dnd = 1) AS dnd,
                 (SELECT count(*) FROM friend_queue WHERE from_uid = :me AND created_at > :hour) AS hour_n,
                 (SELECT count(*) FROM friend_queue WHERE from_uid = :me AND created_at > :day) AS day_n`,
    args: { lo, hi, me, to, hour: now - 3_600_000, day: now - 86_400_000 },
  });
  const w = why.rows[0];
  if (!Number(w.linked)) return { ok: false, why: "not-linked" };
  if (Number(w.dnd)) return { ok: false, why: "dnd" };
  if (Number(w.hour_n) >= L.perHour || Number(w.day_n) >= L.perDay) return { ok: false, why: "limit" };
  return { ok: false, why: "held-cap" };
}

/** The oldest songs held for `uid` (their own step's delivery reads these; the claim re-checks). */
export async function heldFriendSongs(uid: Uid, limit: number): Promise<{ id: string; uri: string }[]> {
  const r = await one({
    sql: "SELECT id, uri FROM friend_queue WHERE to_uid = :uid AND status = 'held' ORDER BY created_at, rowid LIMIT :n",
    args: { uid, n: limit },
  });
  return r.rows.map((x) => ({ id: String(x.id), uri: String(x.uri) }));
}

/** Claim one held song for sending (§6 step 2), only while its pair is linked, both are active and
 *  the receiver's DND is off, and only if `to` is its receiver. False: send nothing. */
export async function claimFriendSong(id: string, to: Uid, now: number): Promise<boolean> {
  const r = await one({
    sql: `UPDATE friend_queue SET status = 'sending', status_at = :now
          WHERE id = :id AND to_uid = :to AND status = 'held' AND ${QUEUE_ROW_LIVE}`,
    args: { now, id, to },
  });
  return r.rowsAffected === 1;
}

/** What Spotify answered for a claimed song. `retry`: back to held with one more attempt, dropped
 *  as failed at the last. */
export async function settleFriendSong(
  id: string,
  outcome: "delivered" | "retry" | "premium" | "failed",
  now: number,
): Promise<void> {
  if (outcome === "retry") {
    await one({
      sql: `UPDATE friend_queue SET attempts = attempts + 1, status_at = :now,
              status = CASE WHEN attempts + 1 >= :max THEN 'dropped' ELSE 'held' END,
              reason = CASE WHEN attempts + 1 >= :max THEN 'failed' ELSE NULL END
            WHERE id = :id AND status = 'sending'`,
      args: { now, max: FRIEND_SEND_LIMITS.attempts, id },
    });
    return;
  }
  await one({
    sql: "UPDATE friend_queue SET status = :status, reason = :reason, status_at = :now WHERE id = :id AND status = 'sending'",
    args: {
      status: outcome === "delivered" ? "delivered" : outcome === "premium" ? "refused" : "dropped",
      reason: outcome === "delivered" ? null : outcome,
      now,
      id,
    },
  });
}

/** The daily chores' friend sweeps (FRIENDS.md §2, §6, §7). Counts per sweep. A held song expires
 *  only while held songs are delivered (SIGNUPS=invite and FRIENDS_LINKING on, tick.ts): while
 *  delivery is paused, none does (lane 72716; FRIENDS.md §6 step 4). Lane 72730: "delivered" is the
 *  signal the worker's delivery reads, the `friends_linking` stamp live at `now`
 *  (FRIENDS_LINKING_FRESH_MS), not this deployment's environment, so a stamp gone stale (no pinger
 *  for 10 minutes) pauses expiry as it pauses delivery; and the 7 days count from the song's clock
 *  (`clock_at`, moved on at each resume by stampFriendsLinking), so they count only time delivery ran. */
export async function friendSweeps(now: number): Promise<Record<string, number>> {
  const invite = signupsMode() === "invite" ? 1 : 0;
  const names = [
    "codes", "pending", "expired", "stuck", "finalRows", "unlinkedRows", "oldReads",
    "orphanLinks", "orphanCodes", "orphanPrefs", "orphanSongs", "orphanReads",
  ];
  const rs = await (await appClient()).batch(
    [
      { sql: "DELETE FROM friend_codes WHERE expires_at <= :now", args: { now } },
      { sql: "DELETE FROM friend_links WHERE state = 'pending' AND created_at <= :before", args: { before: now - FRIEND_PENDING_TTL_MS } },
      {
        sql: `UPDATE friend_queue SET status = 'dropped', reason = 'expired', status_at = :now
              WHERE :invite = 1 AND ${stampLive(STAMP)} AND status = 'held' AND COALESCE(clock_at, created_at) <= :before`,
        args: { now, before: now - FRIEND_SONG_TTL_MS, invite },
      },
      {
        sql: "UPDATE friend_queue SET status = 'dropped', reason = 'failed', status_at = :now WHERE status = 'sending' AND status_at <= :before",
        args: { now, before: now - FRIEND_SENDING_STALE_MS },
      },
      {
        sql: "DELETE FROM friend_queue WHERE status IN ('delivered', 'refused', 'dropped') AND status_at <= :before",
        args: { before: now - FRIEND_SONG_TTL_MS },
      },
      // An unlinked pair's scrubbed rows only count toward the send limits, whose window is a day.
      { sql: "DELETE FROM friend_queue WHERE reason = 'unlinked' AND created_at <= :before", args: { before: now - 86_400_000 } },
      { sql: "DELETE FROM friend_reads WHERE day < :today", args: { today: utcDay(now) } },
      "DELETE FROM friend_links WHERE lo_uid NOT IN (SELECT uid FROM users WHERE status <> 'deleted') OR hi_uid NOT IN (SELECT uid FROM users WHERE status <> 'deleted')",
      "DELETE FROM friend_codes WHERE uid NOT IN (SELECT uid FROM users WHERE status <> 'deleted')",
      "DELETE FROM friend_prefs WHERE uid NOT IN (SELECT uid FROM users WHERE status <> 'deleted')",
      "DELETE FROM friend_queue WHERE from_uid NOT IN (SELECT uid FROM users WHERE status <> 'deleted') OR to_uid NOT IN (SELECT uid FROM users WHERE status <> 'deleted')",
      "DELETE FROM friend_reads WHERE uid NOT IN (SELECT uid FROM users WHERE status <> 'deleted')",
    ],
    "write",
  );
  return Object.fromEntries(names.map((n, i) => [n, rs[i].rowsAffected]));
}
