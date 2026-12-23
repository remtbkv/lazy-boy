// Backfill plays from the Zenbook backstop recorder into the primary store.
//
// The recorder (~/lazyboy-recorder on the Zenbook, lazyboy-recorder.timer) captures
// Spotify recently-played every 15 minutes into its own SQLite file, independently of
// Turso — so a window where the primary was blocked or unreachable is repairable instead
// of a permanent hole. This script replays that capture into the primary, inserting only
// what is missing.
//
// Usage:
//   ssh ubuntu 'python3 -c "import sqlite3,json;\
//     [print(r[0]) for r in sqlite3.connect(\"/home/remtbkv/lazyboy-recorder/backstop.db\")\
//     .execute(\"SELECT raw FROM plays\")]"' > /tmp/backstop.jsonl
//   node --env-file=.env.local scripts/backfill-from-backstop.mjs /tmp/backstop.jsonl --user <OWNER_UID>
//
// `--user` is required and must be the admin (scripts/script-user.mjs): the recorder captures
// Rem's account alone, so its plays belong in no one else's database.
//
// Field mapping mirrors normTrack() in src/lib/spotify/resources.ts exactly (first
// artist only, middle album image, skip local/episode/artist-less tracks) so a
// backfilled row is byte-identical to what the sync would have written.
//
// Backfilled plays get ctx_orphan = NULL, which renders as non-orphan until the next
// orphan recompute gives them a real verdict — same as any play recorded before its
// playlist was cached. The batch closes with import-tail.mjs: it re-opens the skip verdicts
// on both edges of every inserted run, bumps write_seq and drops Home's materialized payload
// (meta.home_payload, db.ts), so the next Home load rebuilds it with the backfilled days, and
// the cached all-time totals (meta.alltime_stats), which the next read recomputes.
//
// Run it AFTER the C1 fix (skips ruled from the previous play) lands, or the re-opened rows
// get verdicts under the old rule.
//
// Pass --db <path-or-url> to target a scratch copy instead of the primary (how the
// known-answer test below is run):
//   node scripts/backfill-from-backstop.mjs /tmp/backstop.jsonl --user <OWNER_UID> --db file:/tmp/scratch.db
import fs from "node:fs";
import { createClient } from "@libsql/client";
import { importTailStmts, insertedRuns } from "./import-tail.mjs";
import { checkScriptDb, scriptUserOrExit, withoutUser } from "./script-user.mjs";

const USER = await scriptUserOrExit(process.argv.slice(2), { adminOnly: true });
const args = withoutUser(process.argv.slice(2));
const dbFlag = args.indexOf("--db");
const dbUrl = dbFlag >= 0 ? args[dbFlag + 1] : process.env.TURSO_DATABASE_URL;
const input = args.find((a) => !a.startsWith("--") && a !== dbUrl);
if (!input || !dbUrl) {
  console.error("usage: backfill-from-backstop.mjs <backstop.jsonl> --user <uid> [--db <url>]");
  process.exit(2);
}

const client = createClient({
  url: dbUrl,
  authToken: dbUrl.startsWith("file:") ? undefined : process.env.TURSO_AUTH_TOKEN,
  intMode: "number",
});
await checkScriptDb(client, USER, dbUrl);

// Mirror of normTrack() in src/lib/spotify/resources.ts.
function normTrack(raw) {
  if (!raw || !raw.id || raw.is_local || raw.type === "episode") return null;
  const artist = raw.artists?.[0]?.name;
  if (!artist) return null;
  const images = raw.album?.images ?? [];
  return {
    id: raw.id,
    artist,
    title: raw.name,
    uri: raw.uri,
    album: raw.album?.name ?? null,
    albumImage: images[1]?.url ?? images[0]?.url ?? null,
    durationMs: raw.duration_ms ?? null,
  };
}

const items = fs
  .readFileSync(input, "utf8")
  .split("\n")
  .filter((l) => l.trim())
  .map((l) => JSON.parse(l));

const stored = (
  await client.execute("SELECT track_id AS t, played_at AS p, context_type AS c FROM plays")
).rows;
const existing = new Set(stored.map((r) => `${r.t}\n${r.p}`));
const insertedAts = [];

let inserted = 0;
const stmts = [];
const queuedTracks = new Set();
for (const it of items) {
  const t = normTrack(it.track);
  if (!t) continue;
  if (existing.has(`${t.id}\n${it.played_at}`)) continue;
  existing.add(`${t.id}\n${it.played_at}`);
  // OR IGNORE on tracks: never clobber a row the app may have enriched since.
  if (!queuedTracks.has(t.id)) {
    queuedTracks.add(t.id);
    stmts.push({
      sql: `INSERT OR IGNORE INTO tracks (id, name, artist, uri, album, album_image, duration_ms)
            VALUES (?,?,?,?,?,?,?)`,
      args: [t.id, t.title, t.artist, t.uri, t.album, t.albumImage, t.durationMs],
    });
  }
  stmts.push({
    sql: `INSERT OR IGNORE INTO plays (track_id, played_at, context_type, context_uri)
          VALUES (?,?,?,?)`,
    args: [t.id, it.played_at, it.context?.type ?? null, it.context?.uri ?? null],
  });
  insertedAts.push(it.played_at);
  inserted++;
}

if (inserted > 0) {
  const verdicted = stored.filter((r) => r.c !== "backfill").map((r) => String(r.p));
  stmts.push(...importTailStmts(insertedRuns(verdicted, insertedAts)));
  await client.batch(stmts, "write");
}
console.log(`backfill: ${items.length} captured, ${inserted} inserted (rest already present)`);
client.close();
