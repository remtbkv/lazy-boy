// Lane 71489 (adversarial review of P2/P3), finding 71489-1, Codex review item 3: a rollback leaves a wrong
// non-NULL plays.listened_ms that rolling forward never repairs.
//
// PLAN §11.3 and §13.1's P2 row promise a safe rollback: "the older build ignores the column, its plays stay NULL,
// and the first pass after rolling forward fills them". That holds for the plays the older build INSERTS. It does
// not hold for the rows it RE-OPENS: a build without P2 re-opens a verdict with `UPDATE plays SET skipped = NULL`
// only (db.ts at 7ef91d82, lines 1010 and 900, quoted below) and re-rules `skipped` only (line 1371), so the row
// keeps a listened_ms measured from its OLD predecessor (or its old duration). This build's skip pass
// (recomputeSkipFlags) "writes only the columns it read as NULL", and its pending set is `skipped IS NULL OR
// listened_ms IS NULL`, so once the older build has re-ruled `skipped` nothing finds the row again; when it has not,
// this build re-rules `skipped` alone. The totals recomputed from the stored columns then sum the stale value, and
// the daily heal compares stored totals with a recompute from the same stale columns, so it reports no drift.
//
// Each case: this build records the plays; the older build's statements (quoted from 7ef91d82's db.ts, the build
// before lane 71480) write a gap insert or a duration arrival; this build rolls forward with a landed tail play, an
// empty tick and the daily heal. Expected (PLAN §11.3, PLAN_LANES "P2": listened_ms is the chain's value): every
// real play's listened_ms equals listenedMs over the chain, and alltime_stats equals allTimeStats over the chain.
import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { processEnv } from "./child-env";
import { allTimeStats, isSkip, listenedMs } from "@/lib/skip-rule";
import { ownerStore, ownerUid } from "./owner-store";
import { play, rawClient, resetStore } from "./adversarial/helpers";

const store = ownerStore();
const root = path.resolve(__dirname, "..");

type Row = { id: number; playedAt: string; trackId: string; durationMs: number | null; skipped: number | null; listenedMs: number | null };

async function chain(): Promise<Row[]> {
  const c = await rawClient();
  const res = await c.execute(`
    SELECT p.id AS id, p.played_at AS playedAt, p.track_id AS trackId, t.duration_ms AS durationMs,
           p.skipped AS skipped, p.listened_ms AS listenedMs
    FROM plays p LEFT JOIN tracks t ON t.id = p.track_id
    WHERE p.context_type IS NULL OR p.context_type <> 'backfill'
    ORDER BY p.played_at ASC, p.track_id ASC`);
  return res.rows.map((r) => ({ ...r }) as unknown as Row);
}

/** The value each real play's listened_ms should hold: listenedMs from its predecessor in the chain. */
function expectedListened(rows: Row[]): Record<string, number> {
  return Object.fromEntries(
    rows.map((r, i) => [`${r.trackId}@${r.playedAt}`, listenedMs(i > 0 ? rows[i - 1].playedAt : null, r.playedAt, r.durationMs)]),
  );
}
const stored = (rows: Row[]) => Object.fromEntries(rows.map((r) => [`${r.trackId}@${r.playedAt}`, r.listenedMs]));

async function totals(): Promise<Record<string, unknown>> {
  const c = await rawClient();
  const r = await c.execute("SELECT value FROM meta WHERE key = 'alltime_stats'");
  const o = JSON.parse(String(r.rows[0].value)) as Record<string, unknown>;
  return { plays: o.plays, uniqueTracks: o.uniqueTracks, durationMs: o.durationMs, since: o.since };
}

// ── The older build (lazyboy db.ts at 7ef91d82, the branch point of lanes 71480/71481) ────────────────────────
/** recordPlays at 7ef91d82 for one out-of-order play: the INSERT (no listened_ms column named, so it lands NULL)
 *  and the successor re-open (db.ts:1009-1018 there), which sets `skipped` NULL and leaves listened_ms as it is. */
async function oldBuildInsert(trackId: string, playedAt: string): Promise<void> {
  const c = await rawClient();
  await c.batch(
    [
      {
        sql: `INSERT OR IGNORE INTO plays (track_id, played_at, context_type, context_uri)
              VALUES (:trackId, :playedAt, NULL, NULL)`,
        args: { trackId, playedAt },
      },
      {
        sql: `UPDATE plays SET skipped = NULL
              WHERE skipped IS NOT NULL AND (
                    (played_at = :at AND (context_type IS NULL OR context_type <> 'backfill'))
                 OR id = (
                  SELECT p.id FROM plays p
                  WHERE p.played_at > :at AND (p.context_type IS NULL OR p.context_type <> 'backfill')
                  ORDER BY p.played_at ASC, p.track_id ASC LIMIT 1))`,
        args: { at: playedAt },
      },
    ],
    "write",
  );
}

/** A duration arrival at 7ef91d82: the track write and reopenVerdictStmts (db.ts:895-907 there), `skipped` only. */
async function oldBuildDurationArrival(trackId: string, durationMs: number): Promise<void> {
  const c = await rawClient();
  await c.batch(
    [
      { sql: "UPDATE tracks SET duration_ms = ? WHERE id = ?", args: [durationMs, trackId] },
      {
        sql: `UPDATE plays SET skipped = NULL
              WHERE track_id IN (?) AND skipped IS NOT NULL
                AND (context_type IS NULL OR context_type <> 'backfill')`,
        args: [trackId],
      },
    ],
    "write",
  );
}

/** The skip pass at 7ef91d82 (recomputeSkipFlags, db.ts:1340-1382 there): every real play with `skipped` NULL is
 *  ruled from its chain predecessor with `UPDATE plays SET skipped = ? WHERE id = ?` (line 1371); listened_ms is
 *  not a column it knows. Then its all-time recompute writes the four fields, without throughId. */
async function oldBuildPasses(): Promise<void> {
  const c = await rawClient();
  const rows = await chain();
  const updates = [];
  for (let i = 0; i < rows.length; i++) {
    if (rows[i].skipped !== null) continue;
    const skipped = isSkip(i > 0 ? rows[i - 1].playedAt : null, rows[i].playedAt, rows[i].durationMs);
    updates.push({ sql: "UPDATE plays SET skipped = ? WHERE id = ?", args: [skipped, rows[i].id] });
  }
  if (updates.length > 0) await c.batch(updates, "write");
  const after = await chain();
  await c.execute({
    sql: `INSERT INTO meta (key, value) VALUES ('alltime_stats', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    args: [JSON.stringify(allTimeStats(after))],
  });
}

/** Rolling forward: a landed tail play, an empty tick, the daily heal. */
async function rollForward(tailAt: string): Promise<void> {
  await store.recordPlays([play("tW", tailAt, 200_000)]);
  await store.recordPlays([]);
  await store.recomputeAllTimeStats({ heal: true });
}

describe("71489-1: a rollback's re-opened rows keep a stale listened_ms after rolling forward (Codex item 3)", () => {
  it("an older build's gap insert re-rules the successor's verdict only; this build never re-measures its listened_ms", async () => {
    await resetStore();
    // tA is 200 s. Y's gap from X is 300 s, so Y ran 200 s (the cap).
    await store.recordPlays([play("tA", "2026-11-10T10:00:00.000Z", 200_000)]);
    await store.recordPlays([play("tA", "2026-11-10T10:05:00.000Z", 200_000)]);
    // The older build inserts Z (tB) at 10:03, between them: Y's predecessor is now Z, 120 s before it, so Y ran
    // 120 s (still not a skip: 120 >= 40% of 200). It re-opens and re-rules Y's `skipped`, not its listened_ms.
    await store.recordPlays([]); // tB's track row, as a library sync would have written it
    const c = await rawClient();
    await c.execute(
      "INSERT OR IGNORE INTO tracks (id, name, artist, uri, album, album_image, duration_ms) VALUES ('tB', 'Song tB', 'Artist tB', 'spotify:track:tB', NULL, NULL, 180000)",
    );
    await oldBuildInsert("tB", "2026-11-10T10:03:00.000Z");
    await oldBuildPasses();

    await rollForward("2026-11-10T11:00:00.000Z");

    const rows = await chain();
    const y = "tA@2026-11-10T10:05:00.000Z";
    console.log(`71489-1 gap insert: stored ${JSON.stringify(stored(rows))}; chain ${JSON.stringify(expectedListened(rows))}`);
    console.log(`71489-1 gap insert: totals ${JSON.stringify(await totals())}; chain ${JSON.stringify(allTimeStats(rows))}`);
    expect(stored(rows)[y], "Y's listened_ms, measured from Z (120 s), not from X").toBe(120_000);
    expect(stored(rows)).toEqual(expectedListened(rows));
    expect(await totals()).toEqual(allTimeStats(rows));
  });

  it("an older build's duration arrival re-rules the verdicts only; the plays keep the 10-minute fallback", async () => {
    await resetStore();
    // tC's duration is unknown when it plays twice, 4 minutes apart: each listened_ms is the fallback capped by its
    // gap (P: no predecessor, 600 s; Q: 240 s).
    await store.recordPlays([play("tC", "2026-11-12T09:00:00.000Z", null)]);
    await store.recordPlays([play("tC", "2026-11-12T09:04:00.000Z", null)]);
    // The older build learns tC is 150 s long (a library sync): the plays ran 150 s each, not 600 and 240.
    await oldBuildDurationArrival("tC", 150_000);
    await oldBuildPasses();

    await rollForward("2026-11-12T10:00:00.000Z");

    const rows = await chain();
    console.log(`71489-1 duration: stored ${JSON.stringify(stored(rows))}; chain ${JSON.stringify(expectedListened(rows))}`);
    console.log(`71489-1 duration: totals ${JSON.stringify(await totals())}; chain ${JSON.stringify(allTimeStats(rows))}`);
    expect(stored(rows)).toEqual(expectedListened(rows));
    expect(await totals()).toEqual(allTimeStats(rows));
  });

  it("rolling forward replaces the older build's right totals with wrong ones, and the daily heal records no drift", async () => {
    await resetStore();
    await store.recordPlays([play("tA", "2026-11-10T10:00:00.000Z", 200_000)]);
    await store.recordPlays([play("tA", "2026-11-10T10:05:00.000Z", 200_000)]);
    const c = await rawClient();
    await c.execute(
      "INSERT OR IGNORE INTO tracks (id, name, artist, uri, album, album_image, duration_ms) VALUES ('tB', 'Song tB', 'Artist tB', 'spotify:track:tB', NULL, NULL, 180000)",
    );
    await oldBuildInsert("tB", "2026-11-10T10:03:00.000Z");
    await oldBuildPasses();
    // The older build's own totals walk the chain in JS, so they are right before the roll-forward.
    const before = await totals();
    expect(before.durationMs).toBe(allTimeStats(await chain()).durationMs);
    await rollForward("2026-11-10T11:00:00.000Z");
    const rows = await chain();
    const drift = await c.execute("SELECT value FROM meta WHERE key = 'alltime_drift'");
    console.log(
      `71489-1 heal: older build's totals ${JSON.stringify(before)}; after rolling forward ${JSON.stringify(await totals())}; ` +
        `chain ${JSON.stringify(allTimeStats(rows))}; alltime_drift ${drift.rows.length ? String(drift.rows[0].value) : "absent"}`,
    );
    expect((await totals()).durationMs).toBe(allTimeStats(rows).durationMs);
  });

  // Lane 71490: the older build is cut off after its insert batch, before its own skip pass and totals, so the
  // successor reaches this build with `skipped` NULL, its stale listened_ms beside it, and the totals still this
  // build's (throughId kept). The pass that re-rules the verdict must re-measure listened_ms from the same predecessor.
  it("an older build cut off after its re-open: this build re-rules the NULL verdict and must re-measure listened_ms with it", async () => {
    await resetStore();
    await store.recordPlays([play("tA", "2026-11-10T10:00:00.000Z", 200_000)]);
    await store.recordPlays([play("tA", "2026-11-10T10:05:00.000Z", 200_000)]);
    const c = await rawClient();
    await c.execute(
      "INSERT OR IGNORE INTO tracks (id, name, artist, uri, album, album_image, duration_ms) VALUES ('tB', 'Song tB', 'Artist tB', 'spotify:track:tB', NULL, NULL, 180000)",
    );
    await oldBuildInsert("tB", "2026-11-10T10:03:00.000Z");
    await rollForward("2026-11-10T11:00:00.000Z");
    const rows = await chain();
    expect(stored(rows)["tA@2026-11-10T10:05:00.000Z"], "Y's listened_ms, measured from Z (120 s), not from X").toBe(120_000);
    expect(stored(rows)).toEqual(expectedListened(rows));
    expect(await totals()).toEqual(allTimeStats(rows));
  });

  // Not the defect: what repaired it at f659991c was a runbook step, verify-derived (it named the stale row, stored
  // 200000 against live 120000) then fill-listened-ms.mjs ("filled 1, unchanged 3") then an empty tick. Since lane
  // 71490's fix the roll-forward repairs the row itself, so after it verify-derived is green and the fill finds
  // nothing to write.
  it("(known answer) after rolling forward verify-derived is green and fill-listened-ms.mjs fills nothing", async () => {
    await resetStore();
    await store.recordPlays([play("tA", "2026-11-10T10:00:00.000Z", 200_000)]);
    await store.recordPlays([play("tA", "2026-11-10T10:05:00.000Z", 200_000)]);
    const c = await rawClient();
    await c.execute(
      "INSERT OR IGNORE INTO tracks (id, name, artist, uri, album, album_image, duration_ms) VALUES ('tB', 'Song tB', 'Artist tB', 'spotify:track:tB', NULL, NULL, 180000)",
    );
    await oldBuildInsert("tB", "2026-11-10T10:03:00.000Z");
    await oldBuildPasses();
    await rollForward("2026-11-10T11:00:00.000Z");
    const env = processEnv({ PATH: process.env.PATH!, HOME: process.env.TMPDIR ?? "/nonexistent", OWNER_UID: ownerUid(), TURSO_DATABASE_URL: process.env.TURSO_DATABASE_URL!, VERIFY_RECHECK_MS: "0" });
    const run = (script: string) => {
      const r = spawnSync(process.execPath, [path.join(root, "scripts", script), "--user", ownerUid()], { cwd: root, encoding: "utf8", env });
      return `${r.stdout}${r.stderr}`;
    };
    const verify = run("verify-derived.mjs");
    const fill = run("fill-listened-ms.mjs");
    if (process.env.LANE71489_REMEDY_OUT) {
      writeFileSync(process.env.LANE71489_REMEDY_OUT, `verify-derived before the fill:\n${verify}\nfill-listened-ms:\n${fill}\n`);
    }
    expect(verify).toMatch(/listened_ms\s+OK\s+4 plays agree/);
    expect(verify).toMatch(/alltime_stats\s+OK\s+plays=4 uniqueTracks=3 durationMs=700000/);
    expect(fill).toMatch(/filled 0, unchanged 4/);
    await store.recordPlays([]);
    const rows = await chain();
    expect(stored(rows)).toEqual(expectedListened(rows));
    expect(await totals()).toEqual(allTimeStats(rows));
  });
});
