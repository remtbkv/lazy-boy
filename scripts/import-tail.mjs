// The shared tail of the offline play importers (backfill-from-backstop.mjs,
// import-extended-history.mjs): what a batch of gap-filling inserts owes the rest of the store.
//
// Skip verdicts are ruled from a play's neighbour, so an insert that lands BETWEEN stored plays
// leaves the stored plays on either side of it with a verdict measured against a neighbour that
// is no longer adjacent. recordPlays (src/lib/db.ts) re-opens those per insert; an importer
// writes hundreds at once, so it re-opens them per RUN — a maximal stretch of inserts that no
// stored play separates. The run's interior is all new rows, pending already; only its two
// edges border stored plays. The rule judges a play by its PREDECESSOR (played_at is an END
// stamp, C1), so the stored play after the run is the one whose verdict moved; the stored play
// before it is re-opened too, which re-rules to the same verdict and costs one row.
// recomputeSkipFlags re-rules every NULL on the next sync that lands a play. listened_ms is
// measured from the same predecessor, so it re-opens with the verdict (P2's pairing rule,
// docs/multi-user/PLAN.md §8.3); the importers insert it NULL, which is pending too.
//
// Re-opening only the oldest captured item's predecessor (the backstop script's first cut)
// missed every window but the first, because the recorder dump spans its whole history
// (lazyboy-review D3, 2026-10-03).

const NOT_BACKFILL = "(context_type IS NULL OR context_type <> 'backfill')";

/** Group inserted played_at stamps into runs no existing stamp separates. An existing stamp
 *  EQUAL to an insert also splits, so its tie-mates sit on a run edge and get re-opened.
 *  Both inputs are ISO strings (which sort chronologically); `existing` excludes backfill
 *  rows, which never take part in a verdict. */
export function insertedRuns(existing, inserted) {
  const ex = [...existing].sort();
  const ins = [...inserted].sort();
  // Count of existing stamps < at (strict) or <= at (inclusive), by binary search.
  const below = (at, inclusive) => {
    let lo = 0;
    let hi = ex.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (ex[mid] < at || (inclusive && ex[mid] === at)) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  };
  const runs = [];
  for (const at of ins) {
    const run = runs[runs.length - 1];
    // Same run iff no existing stamp lies in [run.last, at].
    if (run && below(run.last, false) === below(at, true)) run.last = at;
    else runs.push({ first: at, last: at });
  }
  return runs;
}

const SEG = "CASE WHEN p.context_type = 'backfill' THEN 'catalog' ELSE substr(p.played_at, 1, 7) END";
const SEG_THROUGH = "(SELECT CAST(t.value AS INTEGER) FROM meta t WHERE t.key = 'seg_seq_through')";

/** The history segments' count step (P3, PLAN §9.1; the same SQL as db.ts SEG_COUNT_STMTS): the
 *  plays rows past meta.seg_seq_through add to their segment's `n` and 1 to its `v`, then the
 *  bookmark moves to MAX(id). backfill-scan.mjs runs it after its inserts. */
export function segCountStmts() {
  return [
    {
      sql: `INSERT INTO meta (key, value)
            SELECT 'seg_seq:' || seg, json_object('v', 1, 'n', COUNT(*))
            FROM (SELECT ${SEG} AS seg FROM plays p WHERE p.id > COALESCE(${SEG_THROUGH}, 0))
            WHERE 1 GROUP BY seg
            ON CONFLICT(key) DO UPDATE SET value = json_object(
              'v', COALESCE(json_extract(meta.value, '$.v'), 0) + 1,
              'n', COALESCE(json_extract(meta.value, '$.n'), 0) + json_extract(excluded.value, '$.n'))`,
      args: [],
    },
    {
      sql: `INSERT INTO meta (key, value)
            SELECT 'seg_seq_through', m FROM (SELECT MAX(id) AS m FROM plays WHERE id > COALESCE(${SEG_THROUGH}, 0))
            WHERE m IS NOT NULL
            ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      args: [],
    },
  ];
}

/** The statements that close an import batch: re-open the verdicts on each run's edges, bump
 *  write_seq (the marker every cached read and the client history payload key on), and drop
 *  Home's materialized payload so the next load computes it inline and rebuilds it — the
 *  payload is built in TypeScript on the write path (db.ts rebuildHomePayload), which a node
 *  script cannot call. The cached all-time totals (meta.alltime_stats) are dropped for the
 *  same reason: db.ts getAllTimeStats recomputes and caches them on the next read, so the
 *  All-time card and verify-derived count the imported plays at once (finding 8095-2).
 *  meta.alltime_dirty is set as well (P2, PLAN §8.3; the same SQL as db.ts ALLTIME_DIRTY_STMT),
 *  so the recompute from the stored columns runs once the next pass has ruled the new plays.
 *  The history segments (P3, PLAN §9.1): each run's re-opened edge rows bump their segment's
 *  version before the re-open, and the batch ends with the count step (segCountStmts), which
 *  counts the inserted rows and bumps their segments.
 *  Run after the inserts, in the same batch. */
export function importTailStmts(runs) {
  const edges = `(played_at IN (?, ?) AND ${NOT_BACKFILL})
               OR id = (SELECT id FROM plays WHERE played_at < ? AND ${NOT_BACKFILL}
                        ORDER BY played_at DESC, track_id DESC LIMIT 1)
               OR id = (SELECT id FROM plays WHERE played_at > ? AND ${NOT_BACKFILL}
                        ORDER BY played_at ASC, track_id ASC LIMIT 1)`;
  return [
    ...runs.flatMap((r) => [
      {
        sql: `UPDATE meta SET value = json_set(meta.value, '$.v', COALESCE(json_extract(meta.value, '$.v'), 0) + 1)
              WHERE key IN (SELECT 'seg_seq:' || ${SEG} FROM plays p WHERE p.id IN (SELECT id FROM plays WHERE ${edges}))`,
        args: [r.first, r.last, r.first, r.last],
      },
      {
        sql: `UPDATE plays SET skipped = NULL, listened_ms = NULL
            WHERE ${edges}`,
        args: [r.first, r.last, r.first, r.last],
      },
    ]),
    {
      sql: `INSERT INTO meta (key, value) VALUES ('write_seq', '1')
            ON CONFLICT(key) DO UPDATE SET value = CAST(meta.value AS INTEGER) + 1`,
      args: [],
    },
    { sql: "DELETE FROM meta WHERE key = 'home_payload'", args: [] },
    { sql: "DELETE FROM meta WHERE key = 'alltime_stats'", args: [] },
    {
      sql: `INSERT INTO meta (key, value) VALUES ('alltime_dirty', '1')
            ON CONFLICT(key) DO UPDATE SET value = '1'`,
      args: [],
    },
    ...segCountStmts(),
  ];
}
