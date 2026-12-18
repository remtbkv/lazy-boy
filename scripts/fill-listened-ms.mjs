// P2's one-time fill of plays.listened_ms (multi-user PLAN §8.3, §11.3 step 3).
//
//   node --env-file=.env.local scripts/fill-listened-ms.mjs --user <OWNER_UID> --dry-run   # counts only
//   node --env-file=.env.local scripts/fill-listened-ms.mjs --user <OWNER_UID>             # write
//
// Adds the column and its partial index when missing (additive: min_reader does not move and a build
// without P2 ignores both; that build's new plays stay NULL, which is pending, and P2's skip pass fills
// them). Then one walk of the real-play chain in JS: every real (non-backfill) play ordered
// (played_at, track_id), skipped ones included, ruled from its predecessor in that chain, the chain
// db.ts allTimeStats walks. Writes only rows whose stored value is NULL or differs, at most 500
// statements a batch, the last batch also setting meta.alltime_dirty so the next pass recomputes the
// totals from the stored columns. Catalog (backfill) rows keep NULL. Re-running is safe: a second run
// finds nothing to write. Verify with scripts/verify-derived.mjs (its listened_ms checks).
//
// The value is listenedMs from src/lib/skip-rule.ts (Node strips the types), the function db.ts
// rules with, so the fill cannot drift from the store.
import { createClient } from "@libsql/client";
import { listenedMs } from "../src/lib/skip-rule.ts";
import { checkScriptDb, scriptUserOrExit } from "./script-user.mjs";

const USER = scriptUserOrExit(process.argv.slice(2));
const URL = process.env.TURSO_DATABASE_URL;
if (!URL) throw new Error("TURSO_DATABASE_URL missing (run with --env-file=.env.local)");
const DRY = process.argv.includes("--dry-run");
const BATCH = 500;
const client = createClient({ url: URL, authToken: process.env.TURSO_AUTH_TOKEN, intMode: "number" });
await checkScriptDb(client, USER, URL);

// PLAN_LANES.md "P2: the column, the rule, the totals": the same text db.ts's schema step 2 creates.
const INDEX_SQL = `CREATE INDEX IF NOT EXISTS idx_plays_listened_null ON plays (played_at)
  WHERE listened_ms IS NULL AND (context_type IS NULL OR context_type <> 'backfill')`;

// db.ts orderedRealPlays(), plus the row id to write back to and the stored value.
const playsSql = (hasColumn) => `
  SELECT p.id AS id, p.played_at AS playedAt, p.track_id AS trackId,
         t.duration_ms AS durationMs, p.skipped AS skipped,
         ${hasColumn ? "p.listened_ms" : "NULL"} AS stored
  FROM plays p LEFT JOIN tracks t ON t.id = p.track_id
  WHERE (p.context_type IS NULL OR p.context_type <> 'backfill')
  ORDER BY p.played_at ASC, p.track_id ASC`;

try {
  const cols = await client.execute("PRAGMA table_info(plays)");
  const hasColumn = cols.rows.some((r) => String(r.name) === "listened_ms");
  if (!DRY) {
    if (!hasColumn) await client.execute("ALTER TABLE plays ADD COLUMN listened_ms INTEGER");
    await client.execute(INDEX_SQL);
  }

  const rows = (await client.execute(playsSql(hasColumn))).rows.map((r) => ({ ...r }));
  const writes = [];
  let unchanged = 0;
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    const v = listenedMs(i > 0 ? rows[i - 1].playedAt : null, r.playedAt, r.durationMs);
    if (r.stored !== null && Number(r.stored) === v) unchanged++;
    else writes.push({ sql: "UPDATE plays SET listened_ms = ? WHERE id = ?", args: [v, r.id] });
  }

  if (DRY) {
    console.log(`dry run: would fill ${writes.length}, unchanged ${unchanged}; nothing written`);
  } else {
    const stmts = [
      ...writes,
      {
        sql: `INSERT INTO meta (key, value) VALUES ('alltime_dirty', '1')
              ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
        args: [],
      },
    ];
    let batches = 0;
    for (let i = 0; i < stmts.length; i += BATCH) {
      await client.batch(stmts.slice(i, i + BATCH), "write");
      batches++;
    }
    console.log(`filled ${writes.length}, unchanged ${unchanged}`);
    console.log(`${stmts.length} statements in ${batches} batches of at most ${BATCH}; alltime_dirty set`);
  }
} finally {
  client.close();
}
