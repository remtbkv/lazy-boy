// The scripts' user (multi-user PLAN §6.2 layer 2 and 7, T10): every script that reads or writes a
// user's data names that user with a required `--user <uid>`, checked before it opens that user's
// database. OWNER_UID (read from .env.local with --env-file) is the admin, whose database is
// `lazyboy` at TURSO_DATABASE_URL, as before. Any other uid is looked up in the app database's
// `users` row, the row forUser's identity read takes db_name from (src/lib/identity-read.ts): an
// unknown uid, one being provisioned, deleting or deleted, or a row naming the admin's database
// exits 2 before any user database is opened (finding 71740 A8). These are Rem's tools: agents
// never run them for a friend (CLAUDE.md rule 6).
//
// Where the users rows and a friend's database are: when TURSO_DATABASE_URL is a remote
// database (Rem's .env.local), production's `lazyboy-app` and the friend's `lb-u-<uid>`, reached
// with the Turso platform token from the Keychain and a one-hour token per database, as
// scripts/invite.mjs does (scripts/turso-mac.mjs). When TURSO_DATABASE_URL is a `file:` URL, or
// APP_DATABASE_URL is one (dev, and every test: tests/setup.ts), the app database is that local
// file (app-db.ts's dev rule) and a friend's database is STORE_URL_TEMPLATE's `file:` URL with
// `{db}` (db.ts's rule), so a local run never reaches the Keychain or Turso.
//
// The database a script then opens must name the same owner (meta.owner_uid), as the app's own
// open does (src/lib/db.ts): a local copy without the key (a scratch file, an old dump) passes, a
// remote database without it does not (scripts/phase1-meta-keys.mjs writes it into Rem's;
// invite.mjs writes a friend's at provisioning).
import { existsSync } from "node:fs";
import path from "node:path";
import { createClient } from "@libsql/client";

const UID_RE = /^[a-z2-7]{12}$/;
// The admin's database (db.ts PRIMARY_DB): TURSO_DATABASE_URL.
const PRIMARY_DB = "lazyboy";
// Statuses whose database a script may open: it exists, is the user's, and nothing else owns it.
const OPENABLE = new Set(["invited", "active", "needs_reconnect", "removed", "revoked", "disabled"]);
// The ones refused, with why (PLAN §12.1-12.3).
const REFUSED = {
  provisioning: "invite.mjs --approve has not finished making their database",
  deleting: "the deletion job is removing their data",
  deleted: "their data is gone",
};

export class ScriptUserError extends Error {}

/** Where the scripts read the users rows (see the header). */
export function scriptAppDb(env = process.env) {
  const app = env.APP_DATABASE_URL?.trim();
  if (app?.startsWith("file:")) return { kind: "file", url: app };
  const core = env.TURSO_DATABASE_URL;
  if (core && !core.startsWith("file:")) return { kind: "platform" };
  const dir = core ? path.dirname(core.slice("file:".length)) : path.join(process.cwd(), "data");
  return { kind: "file", url: `file:${path.join(dir, "app.db")}` };
}

// turso-mac.mjs imports src/lib/*.ts, which Node loads with a MODULE_TYPELESS_PACKAGE_JSON warning
// on stderr; it is loaded only on the remote friend path, so the owner's runs and local files print
// nothing else on stderr (lane 71758, the --since and main-guard tests read stderr whole).
let macMemo;
const mac = () => (macMemo ??= import("./turso-mac.mjs"));
// One platform client per deps (one Keychain read), and the real deps built once.
const plats = new WeakMap();
async function platOf(deps) {
  let p = plats.get(deps);
  if (!p) plats.set(deps, (p = (await mac()).platform(deps)));
  return p;
}
let realDepsMemo;
const depsFor = async (env, deps) => deps ?? (realDepsMemo ??= (await mac()).realDeps(env));

async function readUserRow(uid, env, deps) {
  const where = scriptAppDb(env);
  let app;
  let named = where.kind === "file" ? where.url : "";
  if (where.kind === "file") {
    if (!existsSync(where.url.slice("file:".length))) {
      throw new ScriptUserError(`no user ${uid}: there is no app database at ${where.url}`);
    }
    app = createClient({ url: where.url, intMode: "number" });
  } else {
    const d = await depsFor(env, deps);
    const { APP_DB, openByName } = await mac();
    named = APP_DB;
    app = await openByName(d, await platOf(d), APP_DB, "read-only");
    if (!app) throw new ScriptUserError(`no user ${uid}: Turso has no ${APP_DB}`);
  }
  try {
    const r = await app.execute({ sql: "SELECT status, db_name FROM users WHERE uid = ?", args: [uid] });
    return { row: r.rows[0] ?? null, named };
  } catch (e) {
    if (/no such table/i.test(String(e))) return { row: null, named };
    throw e;
  } finally {
    app.close();
  }
}

/** `--user <uid>` from argv, checked against OWNER_UID and the app database's users rows;
 *  `adminOnly` refuses anyone but the admin before any read (the backstop replay: the recorder
 *  captures Rem's account alone). `deps` replaces turso-mac.mjs's real world (tests). */
export async function scriptUser(argv, env = process.env, { adminOnly = false } = {}, deps) {
  const at = argv.indexOf("--user");
  const uid = at >= 0 ? argv[at + 1] : undefined;
  if (!uid || !UID_RE.test(uid)) {
    throw new ScriptUserError("--user <uid> is required: the user whose data this run reads or writes");
  }
  const owner = env.OWNER_UID;
  if (!owner || !UID_RE.test(owner)) {
    throw new ScriptUserError("OWNER_UID is unset or malformed (run with --env-file=.env.local): no user is known");
  }
  if (uid === owner) return { uid, admin: true, dbName: PRIMARY_DB };
  if (adminOnly) throw new ScriptUserError(`${uid} is not the admin; this script runs for the admin alone`);
  const { row, named } = await readUserRow(uid, env, deps);
  if (!row) throw new ScriptUserError(`no user ${uid} in ${named}`);
  const status = String(row.status);
  if (REFUSED[status]) throw new ScriptUserError(`${uid} is ${status}: ${REFUSED[status]}; nothing opened`);
  if (!OPENABLE.has(status)) throw new ScriptUserError(`${uid} is ${status}, a status these scripts do not open`);
  const dbName = String(row.db_name);
  if (dbName === PRIMARY_DB) {
    throw new ScriptUserError(`${uid}'s users row names ${PRIMARY_DB}, the admin's database; nothing opened`);
  }
  return { uid, admin: false, dbName };
}

/** The URL and token of the user's database: TURSO_DATABASE_URL for the admin; a friend's
 *  STORE_URL_TEMPLATE file locally, or their Turso database on a one-hour token. */
export async function scriptStore(user, env = process.env, deps) {
  if (user.dbName === PRIMARY_DB) return { url: env.TURSO_DATABASE_URL, authToken: env.TURSO_AUTH_TOKEN };
  if (scriptAppDb(env).kind === "file") {
    const t = env.STORE_URL_TEMPLATE;
    if (!t || !t.startsWith("file:") || !t.includes("{db}")) {
      throw new ScriptUserError(`no URL for ${user.dbName}: a local app database needs STORE_URL_TEMPLATE as a file: URL with {db}`);
    }
    const url = t.replaceAll("{db}", user.dbName);
    if (!existsSync(url.slice("file:".length))) throw new ScriptUserError(`no database for ${user.uid} at ${url}`);
    return { url, authToken: undefined };
  }
  const d = await depsFor(env, deps);
  const plat = await platOf(d);
  const db = await plat.database(user.dbName);
  if (!db) throw new ScriptUserError(`Turso has no database ${user.dbName} for ${user.uid}`);
  return { url: `https://${db.Hostname}`, authToken: await plat.token(user.dbName) };
}

const orExit = async (f) => {
  try {
    return await f();
  } catch (e) {
    if (!(e instanceof ScriptUserError)) throw e;
    console.error(e.message);
    process.exit(2);
  }
};

/** scriptUser, or the reason on stderr and exit 2. */
export function scriptUserOrExit(argv, opts) {
  return orExit(() => scriptUser(argv, process.env, opts));
}

/** scriptStore, or the reason on stderr and exit 2. */
export function scriptStoreOrExit(user) {
  return orExit(() => scriptStore(user, process.env));
}

/** The arguments with `--user <uid>` taken out, for a script's own parsing. */
export function withoutUser(argv) {
  const at = argv.indexOf("--user");
  return at >= 0 ? [...argv.slice(0, at), ...argv.slice(at + 2)] : argv;
}

/** Refuse a database that names another owner, or a remote one that names none; exit 2. */
export async function checkScriptDb(client, user, url) {
  let owner = null;
  try {
    const r = await client.execute("SELECT value FROM meta WHERE key = 'owner_uid'");
    owner = r.rows[0] ? String(r.rows[0].value) : null;
  } catch {
    owner = null; // no meta table: an empty file
  }
  let why = null;
  if (owner !== null && owner !== user.uid) why = `this database belongs to ${owner}, not ${user.uid}`;
  else if (owner === null && !url.startsWith("file:")) {
    why = user.admin
      ? "this database names no owner (meta.owner_uid): run scripts/phase1-meta-keys.mjs on it first"
      : "this database names no owner (meta.owner_uid), which invite.mjs --approve writes at provisioning";
  }
  if (why) {
    console.error(why);
    process.exit(2);
  }
}
