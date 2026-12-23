// Provision a new, empty database for the app (README Deploy step 1): build the user schema at the
// app's current version and write the four keys its versioned open checks (owner_uid, store_epoch,
// min_reader, schema_version). Without them the app refuses a remote database ("unprovisioned",
// src/lib/db.ts settleOpen); a local file it provisions itself, the same way.
//
// Empty databases only. A database already provisioned for this user at this version is a no-op
// (exit 0, nothing written); any other database that holds a row in any table is refused untouched
// (exit 2): a pre-Phase-1 store takes scripts/phase1-meta-keys.mjs, and a store that names another
// owner is never written. Keys are written last, in one batch, so a run cut off before them leaves
// only empty tables and can be run again.
//
//   node --env-file=.env.local scripts/provision-store.mjs --user <OWNER_UID> --dry-run
//   node --env-file=.env.local scripts/provision-store.mjs --user <OWNER_UID> --apply
//   ... [--db <url>]   another database; default TURSO_DATABASE_URL
//
// Prints what it found and what it wrote; never a token, never more of the URL than its host.
//
// The schema below is a COPY of src/lib/db.ts (CORE_SCHEMA, migrateCore, migrateListenedMs,
// migrateCatalogIndex, migratePlaylistPublic, USER_SCHEMA_VERSION, MIN_READER_WRITTEN): db.ts imports "server-only", react and @/ aliases,
// which plain node cannot load. tests/lane71505-provision-store.test.ts fails when the copy and
// db.ts's own provisioning differ; a new schema step in db.ts goes here too.
import { randomBytes } from "node:crypto";
import { pathToFileURL } from "node:url";
import { createClient } from "@libsql/client";
import { scriptUserOrExit, withoutUser } from "./script-user.mjs";

const SCHEMA_VERSION = 4;
const MIN_READER = 1;

const CORE_SCHEMA = `
    CREATE TABLE IF NOT EXISTS tracks (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      artist TEXT NOT NULL,
      uri TEXT NOT NULL,
      album TEXT,
      album_image TEXT,
      duration_ms INTEGER
    );
    CREATE TABLE IF NOT EXISTS plays (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      track_id TEXT NOT NULL,
      played_at TEXT NOT NULL,
      context_type TEXT,
      context_uri TEXT,
      UNIQUE (track_id, played_at)
    );
    CREATE TABLE IF NOT EXISTS contexts (uri TEXT PRIMARY KEY, name TEXT, type TEXT);
    CREATE INDEX IF NOT EXISTS idx_plays_track ON plays (track_id);
    CREATE INDEX IF NOT EXISTS idx_plays_played_at ON plays (played_at);
    CREATE INDEX IF NOT EXISTS idx_tracks_artist_name ON tracks (lower(artist), lower(name));
    CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);
    CREATE TABLE IF NOT EXISTS playlists (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      owner_id TEXT,
      image TEXT,
      track_count INTEGER,
      position INTEGER
    );
    CREATE TABLE IF NOT EXISTS playlist_tracks (
      playlist_id TEXT NOT NULL,
      position INTEGER NOT NULL,
      track_id TEXT NOT NULL,
      added_at TEXT,
      PRIMARY KEY (playlist_id, position)
    );
    CREATE INDEX IF NOT EXISTS idx_pltracks_pl ON playlist_tracks (playlist_id);
    CREATE INDEX IF NOT EXISTS idx_pltracks_track ON playlist_tracks (track_id);
    CREATE TABLE IF NOT EXISTS saved_tracks (
      track_id TEXT PRIMARY KEY,
      added_at TEXT,
      position INTEGER
    );
`;

// Schema 1's column steps (db.ts migrateCore), in its order, so sqlite_master's DDL matches.
async function migrateCore(client) {
  const cols = async (table) =>
    new Set((await client.execute(`PRAGMA table_info(${table})`)).rows.map((r) => String(r.name)));
  const tracks = await cols("tracks");
  if (!tracks.has("album")) await client.execute("ALTER TABLE tracks ADD COLUMN album TEXT");
  if (!tracks.has("album_image")) await client.execute("ALTER TABLE tracks ADD COLUMN album_image TEXT");
  if (!tracks.has("duration_ms")) await client.execute("ALTER TABLE tracks ADD COLUMN duration_ms INTEGER");
  if (!(await cols("contexts")).has("checked_at")) await client.execute("ALTER TABLE contexts ADD COLUMN checked_at TEXT");
  const plays = await cols("plays");
  if (!plays.has("ctx_orphan")) await client.execute("ALTER TABLE plays ADD COLUMN ctx_orphan INTEGER");
  if (!plays.has("skipped")) await client.execute("ALTER TABLE plays ADD COLUMN skipped INTEGER");
  await client.execute("CREATE INDEX IF NOT EXISTS idx_plays_skip_null ON plays (played_at) WHERE skipped IS NULL");
  await client.execute("CREATE INDEX IF NOT EXISTS idx_plays_context ON plays (context_uri)");
  await client.execute("CREATE INDEX IF NOT EXISTS idx_plays_orphan_null ON plays (id) WHERE ctx_orphan IS NULL");
}

// Schema 2 (db.ts migrateListenedMs).
async function migrateListenedMs(client) {
  const plays = await client.execute("PRAGMA table_info(plays)");
  if (!plays.rows.some((r) => String(r.name) === "listened_ms")) {
    await client.execute("ALTER TABLE plays ADD COLUMN listened_ms INTEGER");
  }
  await client.execute(
    "CREATE INDEX IF NOT EXISTS idx_plays_listened_null ON plays (played_at) WHERE listened_ms IS NULL AND (context_type IS NULL OR context_type <> 'backfill')",
  );
}

// Schema 3 (db.ts migrateCatalogIndex).
async function migrateCatalogIndex(client) {
  await client.execute(
    "CREATE INDEX IF NOT EXISTS idx_plays_catalog ON plays (played_at) WHERE context_type = 'backfill'",
  );
}

// Schema 4 (db.ts migratePlaylistPublic; friends, docs/FRIENDS.md §4): whether Spotify says a playlist is public. 1 public, 0 not,
// NULL unknown (stored before this step, or Spotify sent no value); only 1 counts as public.
async function migratePlaylistPublic(client) {
  const cols = await client.execute("PRAGMA table_info(playlists)");
  for (const col of ["is_public", "is_collab"]) {
    if (!cols.rows.some((r) => String(r.name) === col)) await client.execute(`ALTER TABLE playlists ADD COLUMN ${col} INTEGER`);
  }
}

const KEYS = ["owner_uid", "schema_version", "min_reader", "store_epoch"];

const B32 = "abcdefghijklmnopqrstuvwxyz234567";
function newEpoch() {
  let out = "";
  for (const b of randomBytes(12)) out += B32[b & 31];
  return out;
}

function hostOf(url) {
  return url.startsWith("file:") ? "file" : new URL(url.replace(/^libsql:/, "https:")).host;
}

async function main() {
  const user = await scriptUserOrExit(process.argv.slice(2));
  const args = withoutUser(process.argv.slice(2));
  const apply = args.includes("--apply");
  const dry = args.includes("--dry-run");
  const at = args.indexOf("--db");
  const url = at >= 0 ? args[at + 1] : process.env.TURSO_DATABASE_URL;
  if (apply === dry || !url) {
    console.error("usage: provision-store.mjs --user <uid> (--dry-run | --apply) [--db <url>]");
    process.exit(2);
  }
  const client = createClient({
    url,
    authToken: url.startsWith("file:") ? undefined : process.env.TURSO_AUTH_TOKEN,
    intMode: "number",
  });

  const tables = (
    await client.execute("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
  ).rows.map((r) => String(r.name));
  const readKeys = async () => {
    const r = await client.execute({
      sql: `SELECT key, value FROM meta WHERE key IN (${KEYS.map(() => "?").join(", ")})`,
      args: KEYS,
    });
    return Object.fromEntries(r.rows.map((x) => [String(x.key), String(x.value)]));
  };
  const found = tables.includes("meta") ? await readKeys() : {};
  const report = { host: hostOf(url), tables: tables.length, found };

  if (found.owner_uid !== undefined && found.owner_uid !== user.uid) {
    console.error(`owner_uid is ${found.owner_uid}, not ${user.uid}: refusing to touch another user's database`);
    process.exit(2);
  }
  // Provisioned for this user at this version or later: nothing to do.
  if (
    found.owner_uid === user.uid &&
    found.store_epoch !== undefined &&
    found.min_reader !== undefined &&
    (Number(found.schema_version) || 0) >= SCHEMA_VERSION
  ) {
    console.log(JSON.stringify({ ...report, state: "provisioned", applied: false }, null, 2));
    client.close();
    return;
  }
  // Anything else must hold no row at all (an empty database, or a run cut off before its keys).
  const held = [];
  for (const t of tables) {
    if ((await client.execute(`SELECT 1 FROM "${t.replaceAll('"', '""')}" LIMIT 1`)).rows.length > 0) held.push(t);
  }
  if (held.length > 0) {
    console.error(
      `refusing: the database already holds rows in ${held.join(", ")}; this script provisions an empty database ` +
        "(a store with data and no keys takes scripts/phase1-meta-keys.mjs)",
    );
    process.exit(2);
  }

  const write = {
    owner_uid: user.uid,
    store_epoch: newEpoch(),
    min_reader: String(MIN_READER),
    schema_version: String(SCHEMA_VERSION),
  };
  Object.assign(report, { state: "empty", write, applied: false });
  if (apply) {
    await client.executeMultiple(CORE_SCHEMA);
    await migrateCore(client);
    await migrateListenedMs(client);
    await migrateCatalogIndex(client);
    await migratePlaylistPublic(client);
    await client.batch(
      Object.entries(write).map(([key, value]) => ({ sql: "INSERT INTO meta (key, value) VALUES (?, ?)", args: [key, value] })),
      "write",
    );
    report.applied = true;
    report.now = await readKeys();
  }
  console.log(JSON.stringify(report, null, 2));
  client.close();
}

// Run as a script; imported, do nothing.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
