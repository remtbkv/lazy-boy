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
// statements a batch, setting meta.alltime_dirty so the next pass recomputes the totals from the
// stored columns. Catalog (backfill) rows keep NULL. Re-running is safe: a second run
// finds nothing to write. Verify with scripts/verify-derived.mjs (its listened_ms checks).
//
// Lane 71492 (Codex review items 1, 5 and 8): EVERY batch that writes rows sets alltime_dirty (it
// was the last batch only, so a run cut off after an earlier batch left changed rows with the flag
// clear) and moves the version `v` of each history segment (meta seg_seq:<YYYY-MM>, db.ts P3) whose
// rows it writes, so a segment body built before it is refetched; a run with nothing to write sends
// the flag alone, as before. Each row's UPDATE is guarded at commit: it writes only if the row
// still holds the value read, its song the duration read, and its predecessor in the chain the
// played_at read. A harvest that landed a play before the row (and ruled it) between this run's
// read and its batch keeps its value; such rows are counted as "changed since the read".
//
// The value is listenedMs from src/lib/skip-rule.ts (Node strips the types), the function db.ts
// rules with, so the fill cannot drift from the store.
import { createClient } from "@libsql/client";
import { listenedMs } from "../src/lib/skip-rule.ts";
import { checkScriptDb, scriptStoreOrExit, scriptUserOrExit } from "./script-user.mjs";

const USER = await scriptUserOrExit(process.argv.slice(2));
const STORE = await scriptStoreOrExit(USER);
const URL = STORE.url;
if (!URL) throw new Error("TURSO_DATABASE_URL missing (run with --env-file=.env.local)");
const DRY = process.argv.includes("--dry-run");
const BATCH = 500;
const client = createClient({ url: URL, authToken: STORE.authToken, intMode: "number" });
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

// The guarded write (lane 71492): the value read, the song's duration read and the predecessor's
// played_at read must all still hold at commit. The predecessor is the newest real play before the row
// in the chain order (played_at, track_id), as the walk above orders it. The `q.played_at <=` bound
// repeats what the OR implies so each lookup is a range search of idx_plays_played_at; the OR alone
// walked the index from the newest play to the row, quadratic over the fill (audit 71800 finding 2:
// 153,111 ms for 23,000 plays as written, 21,331 ms with the bound, on a local libSQL file).
const GUARDED_UPDATE_SQL = `UPDATE plays SET listened_ms = ?
  WHERE id = ? AND listened_ms IS ?
    AND (SELECT t.duration_ms FROM tracks t WHERE t.id = plays.track_id) IS ?
    AND (SELECT q.played_at FROM plays q
         WHERE (q.context_type IS NULL OR q.context_type <> 'backfill')
           AND q.played_at <= plays.played_at AND (q.played_at < plays.played_at OR q.track_id < plays.track_id)
         ORDER BY q.played_at DESC, q.track_id DESC LIMIT 1) IS ?`;
const DIRTY_STMT = {
  sql: `INSERT INTO meta (key, value) VALUES ('alltime_dirty', '1')
        ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
  args: [],
};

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
    const prevAt = i > 0 ? rows[i - 1].playedAt : null;
    const v = listenedMs(prevAt, r.playedAt, r.durationMs);
    if (r.stored !== null && Number(r.stored) === v) unchanged++;
    else {
      writes.push({
        month: String(r.playedAt).slice(0, 7),
        stmt: { sql: GUARDED_UPDATE_SQL, args: [v, r.id, r.stored ?? null, r.durationMs ?? null, prevAt] },
      });
    }
  }

  if (DRY) {
    console.log(`dry run: would fill ${writes.length}, unchanged ${unchanged}; nothing written`);
  } else {
    // Each batch: its UPDATEs, the version bump of their months, the dirty flag.
    const per = BATCH - 2;
    let statements = 0;
    let batches = 0;
    let filled = 0;
    for (let i = 0; i === 0 || i < writes.length; i += per) {
      const chunk = writes.slice(i, i + per);
      const stmts = chunk.map((w) => w.stmt);
      const months = [...new Set(chunk.map((w) => w.month))];
      if (months.length > 0) {
        stmts.push({
          sql: `UPDATE meta SET value = json_set(meta.value, '$.v', COALESCE(json_extract(meta.value, '$.v'), 0) + 1)
                WHERE key IN (${months.map(() => "?").join(", ")})`,
          args: months.map((m) => `seg_seq:${m}`),
        });
      }
      stmts.push(DIRTY_STMT);
      const results = await client.batch(stmts, "write");
      for (let k = 0; k < chunk.length; k++) filled += Number(results[k].rowsAffected);
      statements += stmts.length;
      batches++;
    }
    console.log(`filled ${filled}, unchanged ${unchanged}`);
    if (filled < writes.length) {
      console.log(`${writes.length - filled} changed since the read, left as stored (another writer ruled them)`);
    }
    console.log(`${statements} statements in ${batches} batches of at most ${BATCH}; alltime_dirty set`);
  }
} finally {
  client.close();
}
