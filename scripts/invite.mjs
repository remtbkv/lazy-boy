// Sign-up's Mac half (RULINGS Oct 15 12:46 PM; docs/multi-user/PLAN.md §12.1): a friend asks at
// /join; Rem adds their e-mail in Spotify's dashboard (User Management) and approves the request
// here; the script prints the join link to send them; they connect.
//
//   node scripts/invite.mjs --env <file> --list               # the open requests, with their e-mails,
//                                                            #   and the unclaimed invites. Rem runs
//                                                            #   it; an agent never does (agents stay
//                                                            #   off friends' rows), and it refuses
//                                                            #   inside a Claude Code session
//   node scripts/invite.mjs --env <file> --approve <request> # provision lb-u-<uid> and print the join
//                                                            #   link; on an approved request, a new link
//   node scripts/invite.mjs --env <file> --revoke <uid>      # withdraw an unclaimed invite (or a crashed
//                                                            #   approval's provisioning row) and its database
//   node scripts/invite.mjs --env <file> --decline <request> # delete a pending request (a stranger's)
//
// `--env <file>`: production's variables as `vercel env pull --environment=production <file>` writes
// them (KEY="value" lines), in a file outside the repo; the script reads TURSO_PLATFORM_TOKEN,
// TURSO_ORG, APP_DATABASE_URL and LAZYBOY_ORIGIN from it and nothing else. Without it, or when the
// file holds no TURSO_PLATFORM_TOKEN value, the platform token
// comes from the Keychain item `lazyboy-turso-platform`. Either way it stays in memory and is
// never printed. `--dry-run` reads what --approve, --revoke or --decline would change, prints the
// plan and writes nothing (its database tokens are read-only).
//
// Lane 71770: this file imports nothing from src/ or from the other scripts, and nothing outside
// Node's built-ins, so it runs from any branch of the repo with or without node_modules
// (@libsql/client when it resolves, else the Hrana HTTP client below). Its SQL is written for
// the app database at APP_SCHEMA_VERSION and refuses any other (`schemaGuard`); a friend's
// database gets the user schema at USER_SCHEMA_VERSION. tests/lane71770-invite-standalone.test.ts
// holds both equal to src/lib/app-schema.ts and src/lib/user-schema.ts, so a schema step on a
// branch fails that test until this file follows.
//
// --approve refuses once six people hold places (Spotify's User Management: five users besides the
// owner, so Rem and five friends; src/lib/app-db.ts SEATS);
// inserts the users row as `provisioning`, which reserves the uid; creates `lb-u-<uid>` in group
// `default`, applies the user schema and writes the four meta keys (PLAN §4.5); then sets the row
// `invited` and the request `approved` with the join link's token hash, dropping the form's
// per-client key (requests.client_key, app schema step 3: the app must be deployed first, since
// that step lands at the deployment's first open of the app database). A crash leaves a
// `provisioning` row that --approve on the same request resumes and --revoke removes. The 14-day
// expiry of an unclaimed invite runs in the daily chores.
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const API = "https://api.turso.tech/v1";
export const APP_DB = "lazyboy-app";
export const GROUP = "default";
export const ORG = "remtbkv";
export const UID_RE = /^[a-z2-7]{12}$/;
const SEATS = 6;
// Production (docs/quota-forensic/BRIDGE.md); LAZYBOY_ORIGIN overrides it (lane 28's rehearsal).
const ORIGIN = "https://lazyboy-music.vercel.app";
const B32 = "abcdefghijklmnopqrstuvwxyz234567";
// A stranger typed the e-mail and name: print any control or format character escaped, so none
// reaches the terminal as an escape sequence (the form refuses them; this covers older rows).
const shown = (v) => String(v).replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, (c) => `\\u{${c.codePointAt(0).toString(16)}}`);

// ── The schemas this file speaks ────────────────────────────────────────────────────────────
// The app database's version (src/lib/app-schema.ts APP_SCHEMA_VERSION: 2 at production 2bc26885,
// on fix/71730-port and on converge/final a8aa3f7e; 5 from land/71758, whose steps add
// sync_state.tab_at, idx_events_code_at and requests.client_key; 6 from feat/friends, whose step adds the
// four friend tables, docs/FRIENDS.md §3; 7 from fix/72716-friends, whose step adds
// friend_reads.stale_at; 8 from lane 72730 on that branch, whose step adds friend_queue.clock_at).
// Every statement below on `users` and `requests` is written for it.
export const APP_SCHEMA_VERSION = 8;
// A friend's database (src/lib/user-schema.ts): version 4 (P2's listened_ms, P3's catalog index,
// friends' playlists.is_public), every step additive, so min_reader stays 1 and production's
// schema-1 code opens it too.
export const USER_SCHEMA_VERSION = 4;
const USER_MIN_READER = 1;
export const USER_SCHEMA_STATEMENTS = [
  `CREATE TABLE IF NOT EXISTS tracks (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    artist TEXT NOT NULL,
    uri TEXT NOT NULL,
    album TEXT,
    album_image TEXT,
    duration_ms INTEGER
  )`,
  `CREATE TABLE IF NOT EXISTS plays (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    track_id TEXT NOT NULL,
    played_at TEXT NOT NULL,
    context_type TEXT,
    context_uri TEXT,
    ctx_orphan INTEGER,
    skipped INTEGER,
    listened_ms INTEGER,
    UNIQUE (track_id, played_at)
  )`,
  `CREATE TABLE IF NOT EXISTS contexts (uri TEXT PRIMARY KEY, name TEXT, type TEXT, checked_at TEXT)`,
  `CREATE INDEX IF NOT EXISTS idx_plays_track ON plays (track_id)`,
  `CREATE INDEX IF NOT EXISTS idx_plays_played_at ON plays (played_at)`,
  `CREATE INDEX IF NOT EXISTS idx_tracks_artist_name ON tracks (lower(artist), lower(name))`,
  `CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT)`,
  `CREATE TABLE IF NOT EXISTS playlists (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    owner_id TEXT,
    image TEXT,
    track_count INTEGER,
    position INTEGER,
    is_public INTEGER,
    is_collab INTEGER
  )`,
  `CREATE TABLE IF NOT EXISTS playlist_tracks (
    playlist_id TEXT NOT NULL,
    position INTEGER NOT NULL,
    track_id TEXT NOT NULL,
    added_at TEXT,
    PRIMARY KEY (playlist_id, position)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_pltracks_pl ON playlist_tracks (playlist_id)`,
  `CREATE INDEX IF NOT EXISTS idx_pltracks_track ON playlist_tracks (track_id)`,
  `CREATE TABLE IF NOT EXISTS saved_tracks (
    track_id TEXT PRIMARY KEY,
    added_at TEXT,
    position INTEGER
  )`,
  `CREATE INDEX IF NOT EXISTS idx_plays_skip_null ON plays (played_at) WHERE skipped IS NULL`,
  `CREATE INDEX IF NOT EXISTS idx_plays_context ON plays (context_uri)`,
  `CREATE INDEX IF NOT EXISTS idx_plays_orphan_null ON plays (id) WHERE ctx_orphan IS NULL`,
  `CREATE INDEX IF NOT EXISTS idx_plays_listened_null ON plays (played_at) WHERE listened_ms IS NULL AND (context_type IS NULL OR context_type <> 'backfill')`,
  `CREATE INDEX IF NOT EXISTS idx_plays_catalog ON plays (played_at) WHERE context_type = 'backfill'`,
];
/** The four keys of §4.5, written once: a re-run of a crashed provisioning keeps the first. */
export function userMetaStatement(uid, storeEpoch) {
  return {
    sql: `INSERT INTO meta (key, value) VALUES ('owner_uid', :uid), ('schema_version', :v), ('min_reader', :m), ('store_epoch', :e)
          ON CONFLICT(key) DO NOTHING`,
    args: { uid, v: String(USER_SCHEMA_VERSION), m: String(USER_MIN_READER), e: storeEpoch },
  };
}
/** The join link's token as the requests row keeps it (src/lib/request-cookie.ts joinTokenHash). */
export const joinTokenHash = (token) => createHash("sha256").update(`lazyboy:join:v1:${token}`).digest("hex");
// The withdrawal's statements (src/lib/deletion.ts DELETION_SQL readUser, holdInvite, releaseInvite,
// withdrawRequest, withdraw).
// The owner read (src/lib/deletion.ts OWNER_SQL, readOwner): "" for none, whether the row is missing,
// NULL or there is no meta table; any other failure throws.
export const OWNER_SQL = {
  read: "SELECT value FROM meta WHERE key = 'owner_uid'",
  hasMeta: "SELECT count(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'meta'",
};
export const WITHDRAW_SQL = {
  readUser: "SELECT uid, db_name, is_admin, status, status_at, account_id FROM users WHERE uid = :uid",
  holdInvite: `UPDATE users SET status = 'provisioning'
               WHERE uid = :uid AND status IN ('provisioning', 'invited') AND account_id IS NULL AND is_admin = 0`,
  releaseInvite: `UPDATE users SET status = :from
                  WHERE uid = :uid AND status = 'provisioning' AND account_id IS NULL AND is_admin = 0`,
  withdrawRequest: `DELETE FROM requests WHERE uid = :uid AND status IN ('pending', 'approved')`,
  withdraw: `DELETE FROM users WHERE uid = :uid AND status IN ('provisioning', 'invited') AND account_id IS NULL AND is_admin = 0`,
};

// ── The env file ────────────────────────────────────────────────────────────────────────────
/** `vercel env pull`'s file: `# Created by Vercel CLI`, then KEY="value" lines, a value's newlines
 *  written as \n and \r (vercel 54.6.1, src/commands/env/pull.ts escapeValue). An unquoted
 *  KEY=value line is read too. */
export function parseEnvFile(text) {
  const out = {};
  for (const raw of String(text).split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const m = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (!m) continue;
    let v = m[2];
    if (v.length >= 2 && v.startsWith('"') && v.endsWith('"')) v = v.slice(1, -1).replace(/\\n/g, "\n").replace(/\\r/g, "\r");
    else if (v.length >= 2 && v.startsWith("'") && v.endsWith("'")) v = v.slice(1, -1);
    out[m[1]] = v;
  }
  return out;
}

// ── The store client ────────────────────────────────────────────────────────────────────────
const toHrana = (v) => {
  if (v === null || v === undefined) return { type: "null" };
  if (typeof v === "string") return { type: "text", value: v };
  if (typeof v === "bigint") return { type: "integer", value: String(v) };
  if (typeof v === "boolean") return { type: "integer", value: v ? "1" : "0" };
  if (typeof v === "number") {
    if (!Number.isFinite(v)) throw new Error("store: only finite numbers bind");
    return Number.isSafeInteger(v) ? { type: "integer", value: String(v) } : { type: "float", value: v };
  }
  throw new Error(`store: cannot bind a ${typeof v}`);
};
const fromHrana = (v) => {
  switch (v?.type) {
    case "null":
      return null;
    case "integer":
      return Number(v.value);
    case "float":
    case "text":
      return v.value;
    case "blob":
      return Buffer.from(v.base64, "base64");
    default:
      throw new Error(`store: unexpected value type ${v?.type}`);
  }
};
const stmtOf = (s) => {
  const { sql, args } = typeof s === "string" ? { sql: s, args: undefined } : s;
  const out = { sql, want_rows: true };
  if (Array.isArray(args)) out.args = args.map(toHrana);
  else if (args) out.named_args = Object.entries(args).map(([name, value]) => ({ name, value: toHrana(value) }));
  return out;
};
const resultOf = (r) => {
  const names = r.cols.map((c) => c.name);
  const rows = r.rows.map((row) => Object.fromEntries(row.map((v, i) => [names[i], fromHrana(v)])));
  return { columns: names, rows, rowsAffected: Number(r.affected_row_count) };
};

/** A libSQL database over Hrana's HTTP pipeline (v2, JSON: what @libsql/client 0.17 speaks to
 *  Turso), each call its own stream, closed in the same request. `execute` and `batch(stmts,
 *  "write")` answer {rows, rowsAffected} like @libsql/client with intMode "number". The token rides
 *  only in the Authorization header; no error message carries it. */
export function httpStore(url, authToken, fetchImpl = (u, i) => fetch(u, i)) {
  const base = url.replace(/\/+$/, "");
  const host = new URL(base).host;
  const pipeline = async (request) => {
    const res = await fetchImpl(`${base}/v2/pipeline`, {
      method: "POST",
      headers: { authorization: `Bearer ${authToken}`, "content-type": "application/json" },
      body: JSON.stringify({ baton: null, requests: [request, { type: "close" }] }),
    });
    if (!res.ok) throw new Error(`store ${host}: HTTP ${res.status}`);
    const body = await res.json();
    const first = body?.results?.[0];
    if (!first) throw new Error(`store ${host}: no result`);
    if (first.type === "error") throw new Error(`store ${host}: ${first.error?.message ?? "error"}`);
    return first.response;
  };
  return {
    async execute(s) {
      const r = await pipeline({ type: "execute", stmt: stmtOf(s) });
      return resultOf(r.result);
    },
    async batch(stmts, mode = "write") {
      if (mode !== "write") throw new Error(`store: batch mode ${mode} is not supported here`);
      const n = stmts.length;
      const steps = [
        { stmt: { sql: "BEGIN IMMEDIATE", want_rows: false } },
        ...stmts.map((s, i) => ({ condition: { type: "ok", step: i }, stmt: stmtOf(s) })),
        { condition: { type: "ok", step: n }, stmt: { sql: "COMMIT", want_rows: false } },
        { condition: { type: "not", cond: { type: "ok", step: n + 1 } }, stmt: { sql: "ROLLBACK", want_rows: false } },
      ];
      const r = await pipeline({ type: "batch", batch: { steps } });
      const { step_results: results, step_errors: errors } = r.result;
      for (let i = 0; i <= n + 1; i++) {
        if (errors[i]) throw new Error(`store ${host}: ${errors[i].message}`);
      }
      return stmts.map((_, i) => {
        if (!results[i + 1]) throw new Error(`store ${host}: statement ${i} did not run (rolled back)`);
        return resultOf(results[i + 1]);
      });
    },
    close() {},
  };
}

/** @libsql/client when this checkout has it installed (and under the rehearsal's shim), else null. */
async function libsqlClient() {
  try {
    return await import("@libsql/client");
  } catch (e) {
    if (e?.code === "ERR_MODULE_NOT_FOUND") return null;
    throw e;
  }
}

/** The real world. Tests pass their own. */
export function realDeps(env = process.env) {
  return {
    env,
    platformToken: () =>
      execFileSync("security", ["find-generic-password", "-s", "lazyboy-turso-platform", "-w"], { encoding: "utf8" }).trim(),
    fetch: (url, init) => fetch(url, init),
    open: async (url, authToken) => {
      const lib = await libsqlClient();
      return lib ? lib.createClient({ url, authToken, intMode: "number" }) : httpStore(url, authToken);
    },
    readFile: (p) => readFileSync(p, "utf8"),
    log: (s) => console.log(s),
    now: () => Date.now(),
    randomBytes: (n) => randomBytes(n),
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  };
}

// ── Turso's Platform API ────────────────────────────────────────────────────────────────────
export function platform(deps, org = deps.env.TURSO_ORG || ORG) {
  const token = deps.platformToken();
  if (!token) throw new Error("no Turso platform token (TURSO_PLATFORM_TOKEN in the --env file, or the Keychain item lazyboy-turso-platform)");
  const call = async (method, p, body) => {
    const res = await deps.fetch(`${API}/organizations/${org}${p}`, {
      method,
      headers: { Authorization: `Bearer ${token}`, ...(body ? { "content-type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    const json = await res.json().catch(() => ({}));
    return { status: res.status, json };
  };
  return {
    org,
    // Only a 404 is "no such database"; a 200 that does not carry the database (a cut or non-JSON
    // body) throws, as scripts/turso-mac.mjs and the runtime's userDatabaseOwner do.
    async database(name) {
      const r = await call("GET", `/databases/${name}`);
      if (r.status === 404) return null;
      if (r.status !== 200 || !r.json.database?.Hostname) throw new Error(`GET database ${name}: ${r.status} ${r.json.error ?? ""}`);
      return r.json.database;
    },
    // An entry without its `Name` names no database, so it throws, as a failed list does.
    async names() {
      const r = await call("GET", "/databases");
      if (r.status !== 200 || !Array.isArray(r.json.databases)) throw new Error(`list databases: ${r.status} ${r.json.error ?? ""}`);
      return r.json.databases.map((d) => {
        if (typeof d?.Name !== "string") throw new Error(`list databases: an entry without a Name`);
        return d.Name;
      });
    },
    async create(name) {
      const r = await call("POST", "/databases", { name, group: GROUP });
      if (r.status !== 200) throw new Error(`create ${name}: ${r.status} ${r.json.error ?? ""}`);
      return r.json.database;
    },
    async destroy(name) {
      if (!/^lb-u-[a-z2-7]{12}(-r[0-9]{1,3})?$/.test(name)) throw new Error(`refusing to destroy ${name}: only a friend's lb-u-<uid> or its restore's lb-u-<uid>-r<N>`);
      const r = await call("DELETE", `/databases/${name}`);
      if (r.status !== 200 && r.status !== 404) throw new Error(`destroy ${name}: ${r.status}`);
    },
    async token(name, authorization = "full-access") {
      const r = await call("POST", `/databases/${name}/auth/tokens?expiration=1h&authorization=${authorization}`);
      if (r.status !== 200 || !r.json.jwt) throw new Error(`token for ${name}: ${r.status}`);
      return r.json.jwt;
    },
  };
}

const access = (deps) => (deps.dryRun ? "read-only" : "full-access");

/** A client on one database by name, on a one-hour token; null when Turso has no such database. */
async function openByName(deps, plat, name) {
  const db = await plat.database(name);
  if (!db) return null;
  return deps.open(`https://${db.Hostname}`, await plat.token(name, access(deps)));
}

/** The app database production uses, at the schema this file speaks, or a refusal. */
async function openApp(deps, plat) {
  const db = await plat.database(APP_DB);
  if (!db) throw new Error(`${APP_DB} does not exist in org ${plat.org} (scripts/phase2-app-db.mjs creates it)`);
  // The env file's APP_DATABASE_URL is the database production reads: refuse to work on another.
  const want = deps.env.APP_DATABASE_URL?.trim();
  if (want?.startsWith("https://")) {
    const label = (h) => String(h).split(".")[0];
    if (label(new URL(want).hostname) !== label(db.Hostname)) {
      throw new Error(`APP_DATABASE_URL names ${label(new URL(want).hostname)}, but org ${plat.org}'s ${APP_DB} is ${label(db.Hostname)}: refusing`);
    }
  }
  const app = await deps.open(`https://${db.Hostname}`, await plat.token(APP_DB, access(deps)));
  try {
    await schemaGuard(app);
  } catch (e) {
    app.close();
    throw e;
  }
  return app;
}

/** The app database's schema_version must be the one this file's SQL was written for. */
export async function schemaGuard(app) {
  let rows = [];
  try {
    rows = (await app.execute("SELECT key, value FROM app_meta WHERE key IN ('schema_version', 'min_reader')")).rows;
  } catch (e) {
    if (!/no such table/i.test(String(e?.message ?? e))) throw e;
  }
  const keys = Object.fromEntries(rows.map((r) => [String(r.key), String(r.value)]));
  const version = Number(keys.schema_version ?? "0");
  if (version !== APP_SCHEMA_VERSION) {
    throw new Error(
      `${APP_DB} is at schema ${keys.schema_version ?? "none"} (min_reader ${keys.min_reader ?? "none"}), and this invite.mjs is written for schema ${APP_SCHEMA_VERSION}: refusing. Run the invite.mjs of the commit production runs.`,
    );
  }
}

function newUid(deps) {
  let out = "";
  for (const b of deps.randomBytes(12)) out += B32[b & 31];
  return out;
}

// ── The commands ────────────────────────────────────────────────────────────────────────────
async function list(deps) {
  if (deps.env.CLAUDECODE) {
    deps.log("refusing: --list prints friends' e-mails, and agents stay off friends' rows (RULES 11). Rem runs it in his own terminal.");
    return 2;
  }
  const app = await openApp(deps, platform(deps));
  try {
    const r = await app.execute(
      `SELECT r.id, r.status, r.email, r.name, r.created_at, r.uid, u.status AS user_status
       FROM requests r LEFT JOIN users u ON u.uid = r.uid
       WHERE r.status IN ('pending', 'approved') ORDER BY r.created_at`,
    );
    if (!r.rows.length) deps.log("no open requests");
    for (const x of r.rows) {
      const when = new Date(Number(x.created_at)).toISOString().slice(0, 16).replace("T", " ");
      deps.log(`${x.id}  ${x.status}${x.uid ? ` (uid ${x.uid}, ${x.user_status})` : ""}  ${shown(x.email)}  "${shown(x.name)}"  asked ${when} UTC`);
    }
    return 0;
  } finally {
    app.close();
  }
}

/** A friend database's meta keys; empty when it has no meta table yet. */
async function metaOf(c) {
  try {
    const r = await c.execute("SELECT key, value FROM meta WHERE key IN ('owner_uid', 'schema_version', 'min_reader')");
    return Object.fromEntries(r.rows.map((x) => [String(x.key), String(x.value)]));
  } catch (e) {
    if (/no such table/i.test(String(e?.message ?? e))) return {};
    throw e;
  }
}

async function approve(deps, rid) {
  if (!UID_RE.test(rid ?? "")) throw new Error("--approve needs a request id (from --list)");
  const plat = platform(deps);
  const app = await openApp(deps, plat);
  try {
    const now = deps.now();
    const req = (await app.execute({ sql: "SELECT id, email, status, uid FROM requests WHERE id = ?", args: [rid] })).rows[0];
    if (!req) throw new Error(`no request ${rid}`);
    if (req.status !== "pending" && req.status !== "approved") throw new Error(`request ${rid} is ${req.status}`);
    let uid = req.uid == null ? null : String(req.uid);
    const row = uid ? (await app.execute({ sql: "SELECT status FROM users WHERE uid = ?", args: [uid] })).rows[0] : null;
    if (uid && row && row.status !== "provisioning" && row.status !== "invited") throw new Error(`request ${rid}'s user ${uid} is ${row.status}`);

    if (!uid || !row) {
      // Six places: Rem and five friends, every row not yet deleted holding one.
      const held = Number((await app.execute("SELECT count(*) AS n FROM users WHERE status <> 'deleted'")).rows[0].n);
      if (held >= SEATS) throw new Error(`refusing: ${held} people already hold Lazy Boy's ${SEATS} places`);
      if (deps.dryRun) {
        deps.log(`dry run: would reserve a new uid for ${rid} (${held + 1} of ${SEATS} places), create its database lb-u-<uid> at schema ${USER_SCHEMA_VERSION}, mark it invited and print a join link for ${shown(req.email)}. Nothing changed.`);
        return 0;
      }
      uid = newUid(deps);
      // One transaction: the request is linked first, and the row is inserted only if this run's
      // link landed, so two approvals racing on one request cannot leave a stray reservation.
      const [link, ins] = await app.batch(
        [
          { sql: "UPDATE requests SET uid = :uid WHERE id = :rid AND status = 'pending' AND uid IS NULL", args: { uid, rid } },
          {
            sql: `INSERT INTO users (uid, account_id, spotify_id, db_name, status, status_at, is_admin, session_epoch, invited_at)
                  SELECT :uid, NULL, :sid, :db, 'provisioning', :now, 0, 0, :now
                  WHERE EXISTS (SELECT 1 FROM requests WHERE id = :rid AND uid = :uid)`,
            args: { uid, rid, sid: `invite:${rid}`, db: `lb-u-${uid}`, now },
          },
        ],
        "write",
      );
      if (ins.rowsAffected !== 1 || link.rowsAffected !== 1) throw new Error(`request ${rid} changed while approving it; run --list`);
      deps.log(`reserved uid ${uid} (provisioning)`);
    }

    // The friend's database, at USER_SCHEMA_VERSION, with the four keys. Each step is re-runnable.
    const name = `lb-u-${uid}`;
    if (deps.dryRun) {
      const user = await openByName(deps, plat, name);
      if (!user) {
        deps.log(`dry run: ${rid} holds uid ${uid} (${row.status}); would create ${name} at schema ${USER_SCHEMA_VERSION}, mark it invited and print a new join link for ${shown(req.email)}. Nothing changed.`);
        return 0;
      }
      try {
        const meta = await metaOf(user);
        if (meta.owner_uid !== undefined && meta.owner_uid !== uid) throw new Error(`${name} names another owner: refusing`);
        if (Number(meta.min_reader ?? "0") > USER_SCHEMA_VERSION) throw new Error(`${name} needs schema ${meta.min_reader} code (min_reader); this invite.mjs writes schema ${USER_SCHEMA_VERSION}: refusing`);
      } finally {
        user.close();
      }
      deps.log(`dry run: ${rid} holds uid ${uid} (${row.status}); ${name} exists; would bring it to schema ${USER_SCHEMA_VERSION} where it is behind, mark it invited and print a new join link for ${shown(req.email)}. Nothing changed.`);
      return 0;
    }
    if (!(await plat.database(name))) await plat.create(name);
    const user = await openByName(deps, plat, name);
    try {
      const meta = await metaOf(user);
      if (meta.owner_uid !== undefined && meta.owner_uid !== uid) throw new Error(`${name} names owner ${meta.owner_uid}, not ${uid}: refusing`);
      if (Number(meta.min_reader ?? "0") > USER_SCHEMA_VERSION) {
        throw new Error(`${name} needs schema ${meta.min_reader} code (min_reader); this invite.mjs writes schema ${USER_SCHEMA_VERSION}: refusing`);
      }
      // A database provisioned at an older version (production's schema 1) keeps its plays table
      // through CREATE TABLE IF NOT EXISTS, so add the column a later version put in it before the
      // partial index that names it, with db.ts migrateListenedMs's check (71604-1).
      const plays = (await user.execute("PRAGMA table_info(plays)")).rows.map((r) => String(r.name));
      if (plays.length && !plays.includes("listened_ms")) await user.execute("ALTER TABLE plays ADD COLUMN listened_ms INTEGER");
      // And schema 4's playlists.is_public (db.ts migratePlaylistPublic).
      const pls = (await user.execute("PRAGMA table_info(playlists)")).rows.map((r) => String(r.name));
      for (const col of ["is_public", "is_collab"]) {
        if (pls.length && !pls.includes(col)) await user.execute(`ALTER TABLE playlists ADD COLUMN ${col} INTEGER`);
      }
      for (const s of USER_SCHEMA_STATEMENTS) await user.execute(s);
      await user.execute(userMetaStatement(uid, deps.randomBytes(16).toString("hex")));
      const owner = (await user.execute("SELECT value FROM meta WHERE key = 'owner_uid'")).rows[0]?.value;
      if (owner !== uid) throw new Error(`${name} names owner ${owner}, not ${uid}: refusing`);
    } finally {
      user.close();
    }

    const token = deps.randomBytes(32).toString("base64url");
    const [, done] = await app.batch(
      [
        { sql: "UPDATE users SET status = 'invited', status_at = :now WHERE uid = :uid AND status = 'provisioning'", args: { uid, now } },
        {
          sql: `UPDATE requests SET status = 'approved', status_at = :now, join_hash = :h, client_key = NULL
                WHERE id = :rid AND uid = :uid AND status IN ('pending', 'approved')
                  AND EXISTS (SELECT 1 FROM users WHERE uid = :uid AND status = 'invited')`,
          args: { uid, rid, now, h: joinTokenHash(token) },
        },
      ],
      "write",
    );
    if (done.rowsAffected !== 1) throw new Error(`request ${rid} could not be marked approved`);
    const origin = deps.env.LAZYBOY_ORIGIN || ORIGIN;
    // The dashboard step first, so the link never reaches the friend before Spotify accepts them
    // (lane 71715 §3 step 4), then the message to paste as it stands (§1.4).
    deps.log(`1. Spotify dashboard, the app, User Management: add ${shown(req.email)} (name and that e-mail), if you have not yet. Do it before you send the message below.`);
    deps.log(`2. Approved ${rid} as uid ${uid}. Paste this to them:`);
    deps.log(`You're in. Open this on the device you'll use and tap Connect Spotify: ${origin}/api/join/link?t=${token} Good for 14 days.`);
    return 0;
  } finally {
    app.close();
  }
}

/** Whether a database is the uid's: `lb-u-<uid>` or a restore's `lb-u-<uid>-r<N>` (deletion.ts isUsersDb). */
const isUsersDb = (uid, name) => /^(lb-u-[a-z2-7]{12})(-r[0-9]{1,3})?$/.exec(name)?.[1] === `lb-u-${uid}`;

/** A database's owner_uid (deletion.ts readOwner); null when Turso has no such database. */
async function ownerOf(deps, plat, name) {
  const c = await openByName(deps, plat, name);
  if (!c) return null;
  try {
    let rows;
    try {
      rows = (await c.execute(OWNER_SQL.read)).rows;
    } catch (e) {
      if (Number((await c.execute(OWNER_SQL.hasMeta)).rows[0]?.n) === 0) return "";
      throw e;
    }
    return rows[0]?.value == null ? "" : String(rows[0].value);
  } finally {
    c.close();
  }
}

/** The withdrawal of an unclaimed invite (src/lib/deletion.ts withdrawInvite, with its guard): the
 *  admin, a row not naming one of the uid's databases, and a database of the uid's owned by another
 *  uid are refused; the row's own database without the uid as owner is refused too, except under a
 *  `provisioning` row, whose crashed approval made it (71712-2). The row's database and lb-u-<uid> are
 *  looked up by name, every restore of the uid's comes from Turso's list, and a list that leaves out
 *  one Turso has cuts the run short (it waits). Returns the databases that exist, restores first. */
async function withdrawPlan(deps, plat, app, uid) {
  const x = (await app.execute({ sql: WITHDRAW_SQL.readUser, args: { uid } })).rows[0];
  if (!x) return { kind: "done", gone: true };
  if (Number(x.is_admin) === 1) return { kind: "refused", reason: "admin" };
  const status = String(x.status);
  if (status !== "provisioning" && status !== "invited") return { kind: "refused", reason: "status" };
  const db = String(x.db_name);
  if (!isUsersDb(uid, db)) return { kind: "refused", reason: "name" };
  const existing = [];
  try {
    const listed = await plat.names();
    const byName = [...new Set([db, `lb-u-${uid}`])];
    const names = [...listed.filter((n) => !byName.includes(n) && isUsersDb(uid, n)), ...byName];
    for (const name of names) {
      const owner = await ownerOf(deps, plat, name);
      if (owner === null) continue;
      if (byName.includes(name) && !listed.includes(name)) throw new Error(`withdraw ${uid}: Turso's list does not name ${name}`);
      const ownless = owner === "" && (name !== db || status === "provisioning");
      if (owner !== uid && !ownless) return { kind: "refused", reason: "owner-mismatch" };
      existing.push(name);
    }
  } catch {
    return { kind: "pending", step: "destroy" };
  }
  return { kind: "go", existing, status };
}

async function revoke(deps, uid) {
  if (!UID_RE.test(uid ?? "")) throw new Error("--revoke needs a uid");
  const plat = platform(deps);
  const app = await openApp(deps, plat);
  try {
    // An id no users row has (a request id copied from --list, a typo, a uid already withdrawn) is
    // named, not reported withdrawn: withdrawInvite answers done for a missing row (71724 F7).
    if (!(await app.execute({ sql: "SELECT 1 FROM users WHERE uid = ?", args: [uid] })).rows[0]) {
      const req = (await app.execute({ sql: "SELECT status FROM requests WHERE id = ?", args: [uid] })).rows[0];
      deps.log(
        req
          ? `not withdrawn: ${uid} is a request id (${req.status}), not a uid. --revoke takes the uid --list shows; --decline ${uid} removes a pending request`
          : `not withdrawn: no user ${uid}`,
      );
      return 1;
    }
    const p = await withdrawPlan(deps, plat, app, uid);
    if (p.kind === "go" && deps.dryRun) {
      deps.log(`dry run: would ${p.existing.length ? `destroy ${p.existing.join(", ")}, then ` : ""}delete ${uid}'s users row (${p.status}) and its request. Nothing changed.`);
      return 0;
    }
    if (p.kind === "go") {
      // Held first, as deletion.ts withdrawInvite does: a claim that comes later finds nothing to
      // claim (71712 F6). A failed destroy puts the row back as it was found (71760, 71724 F5).
      const held = await app.execute({ sql: WITHDRAW_SQL.holdInvite, args: { uid } });
      if (held.rowsAffected !== 1) {
        deps.log(`not withdrawn: refused status`);
        return 1;
      }
      try {
        for (const name of p.existing) await plat.destroy(name);
      } catch {
        await app.execute({ sql: WITHDRAW_SQL.releaseInvite, args: { uid, from: p.status } }).catch(() => {});
        deps.log(`not withdrawn: pending destroy`);
        return 1;
      }
      await app.batch(
        [
          { sql: WITHDRAW_SQL.withdrawRequest, args: { uid } },
          { sql: WITHDRAW_SQL.withdraw, args: { uid } },
        ],
        "write",
      );
    }
    const done = p.kind === "go" || p.kind === "done";
    if (deps.dryRun && done) deps.log(`dry run: no users row ${uid}; nothing to withdraw. Nothing changed.`);
    else deps.log(done ? `withdrew ${uid}` : `not withdrawn: ${p.kind} ${p.reason ?? p.step}`);
    return done ? 0 : 1;
  } finally {
    app.close();
  }
}

async function decline(deps, rid) {
  if (!UID_RE.test(rid ?? "")) throw new Error("--decline needs a request id");
  const app = await openApp(deps, platform(deps));
  try {
    const open = "FROM requests WHERE id = ? AND status = 'pending' AND uid IS NULL";
    if (deps.dryRun) {
      const n = Number((await app.execute({ sql: `SELECT count(*) AS n ${open}`, args: [rid] })).rows[0].n);
      deps.log(n ? `dry run: would delete request ${rid}. Nothing changed.` : `dry run: no pending request ${rid}. Nothing changed.`);
      return n ? 0 : 1;
    }
    const r = await app.execute({ sql: `DELETE ${open}`, args: [rid] });
    deps.log(r.rowsAffected ? `deleted request ${rid}` : `no pending request ${rid} (an approved one is withdrawn with --revoke <uid>)`);
    return r.rowsAffected ? 0 : 1;
  } finally {
    app.close();
  }
}

const USAGE = "usage: invite.mjs [--env <file>] [--dry-run] --list | --approve <request id> | --revoke <uid> | --decline <request id>";

/** `--env <file>` and `--dry-run` anywhere; the rest is the command and its argument. */
function parseArgs(argv) {
  const rest = [];
  let envFile = null;
  let dryRun = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--dry-run") dryRun = true;
    else if (a === "--env") envFile = argv[++i] ?? "";
    else if (a.startsWith("--env=")) envFile = a.slice(6);
    else rest.push(a);
  }
  return { envFile, dryRun, rest };
}

// The git checkout this file sits in (the nearest directory up holding `.git`; none for a copy run
// from outside one). A production env file inside it is refused: Next loads `.env.local` and
// `.env.production.local` into every dev server and build, and lanes copy the checkout
// (review-security.md R8: the platform token belongs outside the repo).
function checkoutOf(dir) {
  for (let d = dir; ; d = path.dirname(d)) {
    if (existsSync(path.join(d, ".git"))) return d;
    if (path.dirname(d) === d) return null;
  }
}
const REPO = checkoutOf(path.dirname(fileURLToPath(import.meta.url)));

/** The env file's variables over the shell's, its platform token in place of the Keychain's. */
function withEnvFile(deps, envFile) {
  if (REPO && path.resolve(envFile).startsWith(REPO + path.sep)) {
    throw new Error(`--env ${envFile} is inside the repo: keep production's variables outside it (security R8), e.g. vercel env pull --environment=production ~/.lazyboy-prod.env`);
  }
  let text;
  try {
    text = (deps.readFile ?? ((p) => readFileSync(p, "utf8")))(envFile);
  } catch (e) {
    throw new Error(`cannot read --env ${envFile}: ${e.code ?? e.message}`);
  }
  const vars = parseEnvFile(text);
  if (vars.VERCEL_ENV && vars.VERCEL_ENV !== "production") {
    throw new Error(`${envFile} holds Vercel's ${vars.VERCEL_ENV} variables; pull production's: vercel env pull --environment=production ${envFile}`);
  }
  const token = vars.TURSO_PLATFORM_TOKEN?.trim();
  if (!token) {
    deps.log(`${envFile} has no TURSO_PLATFORM_TOKEN value; using the Keychain item lazyboy-turso-platform`);
  }
  const env = { ...deps.env };
  for (const k of ["TURSO_ORG", "APP_DATABASE_URL", "LAZYBOY_ORIGIN"]) if (vars[k]) env[k] = vars[k];
  return { ...deps, env, platformToken: token ? () => token : deps.platformToken };
}

export async function main(argv, deps = realDeps()) {
  const { envFile, dryRun, rest } = parseArgs(argv);
  const [cmd, arg] = rest;
  if (!["--list", "--approve", "--revoke", "--decline"].includes(cmd) || envFile === "") {
    deps.log(USAGE);
    return 2;
  }
  if (envFile) deps = withEnvFile(deps, envFile);
  deps = { ...deps, dryRun };
  if (cmd === "--list") return list(deps);
  if (cmd === "--approve") return approve(deps, arg);
  if (cmd === "--revoke") return revoke(deps, arg);
  return decline(deps, arg);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (e) => {
      console.error(`invite: ${e.message}`);
      process.exit(1);
    },
  );
}
