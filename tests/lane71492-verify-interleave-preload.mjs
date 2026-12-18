// Lane 71492 (Codex review item 5): loaded with `node --import` ahead of scripts/verify-derived.mjs by
// tests/lane71492-fill-verify-scripts.test.ts. Each time the verifier's client has read
// SUM(listened_ms), a competing writer commits one more real play and the totals that count it, in one
// write transaction, before the verifier's next statement runs: what a harvest landing mid-check does.
// A verifier that reads the sum and meta.alltime_stats in two statements sees them from two snapshots;
// one that reads both in one batch sees one. Touches only the throwaway store the test names.
import { createClient } from "@libsql/client";

const probe = createClient({ url: process.env.TURSO_DATABASE_URL, intMode: "number" });
const proto = Object.getPrototypeOf(probe);
const execute = proto.execute;
const batch = proto.batch;
const sqlOf = (s) => (typeof s === "string" ? s : String(s.sql));
const isSum = (s) => /SUM\(listened_ms\)/.test(sqlOf(s));
let busy = false;

async function appendOnePlay() {
  busy = true;
  try {
    const newest = await execute.call(
      probe,
      "SELECT played_at AS at FROM plays WHERE context_type IS NULL OR context_type <> 'backfill' ORDER BY played_at DESC LIMIT 1",
    );
    const at = new Date(Date.parse(String(newest.rows[0].at)) + 100_000).toISOString();
    // tA (200 s) ending 100 s after the newest play: a 100,000 ms play, not a skip.
    await batch.call(
      probe,
      [
        { sql: "INSERT INTO plays (track_id, played_at, ctx_orphan, skipped, listened_ms) VALUES ('tA', ?, 0, 0, 100000)", args: [at] },
        {
          sql: `UPDATE meta SET value = json_set(value, '$.plays', json_extract(value, '$.plays') + 1,
                  '$.durationMs', json_extract(value, '$.durationMs') + 100000) WHERE key = 'alltime_stats'`,
          args: [],
        },
      ],
      "write",
    );
    console.error(`[lane71492 preload] appended a play at ${at}`);
  } finally {
    busy = false;
  }
}

proto.execute = async function (stmt, args) {
  const r = await execute.call(this, stmt, args);
  if (!busy && isSum(stmt)) await appendOnePlay();
  return r;
};
proto.batch = async function (stmts, mode) {
  const r = await batch.call(this, stmts, mode);
  if (!busy && stmts.some(isSum)) await appendOnePlay();
  return r;
};
