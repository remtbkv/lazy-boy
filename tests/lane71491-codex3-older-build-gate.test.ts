// Lane 71491, Codex review item 3 after lane 71490's fix (160c4ffa): rolling forward from a build without P2.
//
// reopenAfterOlderBuild (db.ts) repairs the rows an older build re-ruled only when the stored alltime_stats has no
// throughId, that is when the older build's own all-time recompute ran after this build's. That build (7ef91d82, the
// branch point of lanes 71480/71481, and production's mu/deploy-p4a) recomputes behind a 10-minute gate (30 in
// economy and freeze) read from meta.alltime_at, which it stamps on each recompute and which this build never wrote:
//   if (v && Date.now() - (Number(v) || 0) < gateMs) return;   (7ef91d82 db.ts:1062, mu/deploy-p4a db.ts:986)
// So the stamp the older build wrote before P2's deploy stays in the store. Rolled back within its gate, the older
// build inserts into a gap, re-rules the successor's `skipped` and skips its recompute; rolled forward before the
// gate opens, the totals still carry this build's throughId, nothing walks the chain, and the successor keeps the
// listened_ms measured from its old predecessor.
//
// The older build's statements are quoted from 7ef91d82 as tests/lane71489-1-rollback-stale-listened.test.ts does.
import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { allTimeStats, isSkip, listenedMs } from "@/lib/skip-rule";
import { ownerStore, ownerUid } from "./owner-store";
import { play, rawClient, resetStore } from "./adversarial/helpers";

const store = ownerStore();
const root = path.resolve(__dirname, "..");
const GATE_MS = 10 * 60_000; // ALLTIME_GATE_MS.normal at 7ef91d82 (src/lib/budget/modes.ts)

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
const stored = (rows: Row[]) => Object.fromEntries(rows.map((r) => [`${r.trackId}@${r.playedAt}`, r.listenedMs]));
const expected = (rows: Row[]) =>
  Object.fromEntries(rows.map((r, i) => [`${r.trackId}@${r.playedAt}`, listenedMs(i > 0 ? rows[i - 1].playedAt : null, r.playedAt, r.durationMs)]));

async function setMetaRaw(key: string, value: string): Promise<void> {
  const c = await rawClient();
  await c.execute({ sql: "INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", args: [key, value] });
}

/** 7ef91d82's out-of-order insert and successor re-open (db.ts:1009-1018 there): `skipped` only. */
async function oldBuildInsert(trackId: string, playedAt: string): Promise<void> {
  const c = await rawClient();
  await c.batch(
    [
      { sql: `INSERT OR IGNORE INTO plays (track_id, played_at, context_type, context_uri) VALUES (:trackId, :playedAt, NULL, NULL)`, args: { trackId, playedAt } },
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

/** 7ef91d82's skip pass (db.ts:1371 there): `UPDATE plays SET skipped = ? WHERE id = ?`, listened_ms unknown to it. */
async function oldBuildSkipPass(): Promise<void> {
  const c = await rawClient();
  const rows = await chain();
  const updates = [];
  for (let i = 0; i < rows.length; i++) {
    if (rows[i].skipped !== null) continue;
    updates.push({ sql: "UPDATE plays SET skipped = ? WHERE id = ?", args: [isSkip(i > 0 ? rows[i - 1].playedAt : null, rows[i].playedAt, rows[i].durationMs), rows[i].id] });
  }
  if (updates.length > 0) await c.batch(updates, "write");
}

/** 7ef91d82's maybeRecomputeAllTimeStats after a landed play: the gate on alltime_at, then the chain walk's totals
 *  (four fields, no throughId) and a fresh stamp. Answers whether it recomputed. */
async function oldBuildMaybeRecompute(): Promise<boolean> {
  const c = await rawClient();
  const r = await c.execute("SELECT value FROM meta WHERE key = 'alltime_at'");
  const v = r.rows.length ? String(r.rows[0].value) : null;
  if (v && Date.now() - (Number(v) || 0) < GATE_MS) return false;
  await setMetaRaw("alltime_stats", JSON.stringify(allTimeStats(await chain())));
  await setMetaRaw("alltime_at", String(Date.now()));
  return true;
}

/** The older build lands a gap play between X (10:00) and Y (10:05): Z at 10:03, so Y ran 120 s, not 200. */
async function olderBuildGapInsert(): Promise<void> {
  const c = await rawClient();
  await c.execute(
    "INSERT OR IGNORE INTO tracks (id, name, artist, uri, album, album_image, duration_ms) VALUES ('tB', 'Song tB', 'Artist tB', 'spotify:track:tB', NULL, NULL, 180000)",
  );
  await oldBuildInsert("tB", "2026-11-10T10:03:00.000Z");
  await oldBuildSkipPass();
}

/** The store as P2's deploy leaves it: the running build stamped alltime_at at its last recompute, minutes ago,
 *  then this build recorded X and Y and ran its first recompute (PLAN §11.3 step 4). */
async function deployedP2(): Promise<void> {
  await resetStore();
  await setMetaRaw("alltime_at", String(Date.now() - 2 * 60_000));
  await store.recordPlays([play("tA", "2026-11-10T10:00:00.000Z", 200_000)]);
  await store.recordPlays([play("tA", "2026-11-10T10:05:00.000Z", 200_000)]);
  await store.recomputeAllTimeStats();
}

async function rollForward(): Promise<void> {
  await store.recordPlays([play("tW", "2026-11-10T11:00:00.000Z", 200_000)]);
  await store.recordPlays([]);
  await store.recomputeAllTimeStats({ heal: true });
}

describe("71491, Codex item 3: a rollback inside the older build's all-time gate", () => {
  it("the older build's first landed play recomputes its totals, so rolling forward re-measures the row it re-ruled", async () => {
    await deployedP2();
    await olderBuildGapInsert();
    const recomputed = await oldBuildMaybeRecompute();
    await rollForward();
    const rows = await chain();
    expect(recomputed, "the older build's gate is open: this build left it no alltime_at stamp").toBe(true);
    expect(stored(rows)["tA@2026-11-10T10:05:00.000Z"], "Y's listened_ms, measured from Z (120 s), not from X").toBe(120_000);
    expect(stored(rows)).toEqual(expected(rows));
    const c = await rawClient();
    const t = JSON.parse(String((await c.execute("SELECT value FROM meta WHERE key = 'alltime_stats'")).rows[0].value));
    expect({ plays: t.plays, uniqueTracks: t.uniqueTracks, durationMs: t.durationMs, since: t.since }).toEqual(allTimeStats(rows));
  });

  it("every recompute leaves no alltime_at stamp, the daily heal's included", async () => {
    await resetStore();
    const c = await rawClient();
    const stamp = async () => (await c.execute("SELECT 1 FROM meta WHERE key = 'alltime_at'")).rows.length;
    await setMetaRaw("alltime_at", String(Date.now()));
    await store.recordPlays([play("tA", "2026-11-10T10:00:00.000Z", 200_000)]);
    await store.recomputeAllTimeStats();
    expect(await stamp()).toBe(0);
    await setMetaRaw("alltime_at", String(Date.now()));
    await store.recomputeAllTimeStats({ heal: true });
    expect(await stamp()).toBe(0);
  });

  // The window that stays: an older build cut off between its skip pass and its recompute. Then the totals keep
  // this build's throughId and only the runbook step finds the row: verify-derived names it, fill-listened-ms
  // rewrites it and sets alltime_dirty, and one tick recomputes the totals.
  it("(known answer, the runbook step) after a cut-off older build, verify-derived names the stale row and the fill repairs it", async () => {
    await deployedP2();
    await olderBuildGapInsert();
    await rollForward();
    expect(stored(await chain())["tA@2026-11-10T10:05:00.000Z"], "the cut-off older build's stale value").toBe(200_000);
    const env = { PATH: process.env.PATH!, HOME: process.env.TMPDIR ?? "/nonexistent", OWNER_UID: ownerUid(), TURSO_DATABASE_URL: process.env.TURSO_DATABASE_URL!, VERIFY_RECHECK_MS: "0" };
    const run = (script: string) => {
      const r = spawnSync(process.execPath, [path.join(root, "scripts", script), "--user", ownerUid()], { cwd: root, encoding: "utf8", env });
      return `${r.stdout}${r.stderr}`;
    };
    const before = run("verify-derived.mjs");
    const fill = run("fill-listened-ms.mjs");
    // [Lane 71601's port onto mu/deploy-p4a: an empty recordPlays sends no statement on this line
    // (tests/isolation/open.test.ts T8), so the tick here is an unchanged harvest, the last play sent again,
    // which reads alltime_dirty as main's empty tick does.]
    await store.recordPlays([play("tW", "2026-11-10T11:00:00.000Z", 200_000)]);
    const after = run("verify-derived.mjs");
    if (process.env.LANE71491_OUT) {
      writeFileSync(process.env.LANE71491_OUT, `--- verify-derived before\n${before}\n--- fill-listened-ms\n${fill}\n--- verify-derived after one tick\n${after}\n`);
    }
    expect(before).toMatch(/listened_ms\s+FAIL\s+1 of 4 plays disagree with the chain; examples: played_at=2026-11-10T10:05:00.000Z track=tA stored=200000 live=120000/);
    expect(fill).toMatch(/filled 1, unchanged 3/);
    expect(after).toMatch(/listened_ms\s+OK\s+4 plays agree/);
    expect(after).toMatch(/alltime_stats\s+OK\s+plays=4 uniqueTracks=3 durationMs=700000/);
    const rows = await chain();
    expect(stored(rows)).toEqual(expected(rows));
  });
});
