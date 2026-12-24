// Recompute-from-source verifier for the store's DERIVED values.
//
// src/lib/db.ts caches four values that are cheap to read and expensive to compute, and
// keeps them fresh by hand-maintained invalidation (recomputeAllTimeStats /
// recomputeUniqueSongCount / recomputeOrphanFlags / recomputeSkipFlags, each called from the
// writes that can change them). Nothing checked that the stored answers still equal what the source data
// says. This script is that check: it recomputes each value from source and exits non-zero,
// naming the diff, when a stored value disagrees.
//
// Runs against the PRIMARY (TURSO_DATABASE_URL) — the source of truth, and the client
// db.ts itself uses for every `meta` read. Read-only unless --demo is passed.
//
//   node --env-file=.env.local scripts/verify-derived.mjs --user <OWNER_UID>          # verify (read-only)
//   node --env-file=.env.local scripts/verify-derived.mjs --user <OWNER_UID> --demo    # prove it catches corruption
//
// --demo deliberately corrupts each stored value ON THE LIVE PRIMARY for a few seconds and
// checks that the verifier fails on it, then restores the saved original (in a finally, so a
// crash can't leave the corruption behind). A green run on untouched data proves nothing on
// its own: the bar is BOTH sides — fail on every injected corruption AND pass on clean data.
// A verifier that always passes, or always fails, meets neither half.
import { createClient } from "@libsql/client";
import { checkScriptDb, scriptStoreOrExit, scriptUserOrExit } from "./script-user.mjs";

const USER = await scriptUserOrExit(process.argv.slice(2));
const STORE = await scriptStoreOrExit(USER);

const URL_PRIMARY = STORE.url;
const AUTH = STORE.authToken;
if (!URL_PRIMARY) throw new Error("TURSO_DATABASE_URL missing (run with --env-file=.env.local)");

const DEMO = process.argv.includes("--demo");
// How long a mid-flight sync gets to finish before a mismatch is called a real failure.
// The tests set VERIFY_RECHECK_MS=0 (tests/lane811{1,2}-helpers.ts); production runs leave it unset.
const RACE_RECHECK_MS = Number(process.env.VERIFY_RECHECK_MS ?? 2000);

// ── logic shared with / copied from src/lib/db.ts ──────────────────────────────────────
// These must match the store, or the comparison is meaningless. The skip verdict and the
// listened-time math are imported from the module db.ts itself uses (Node strips the types),
// so they cannot drift; the SQL below is copied and names its source.
import { allTimeStats, isSkip, listenedMs } from "../src/lib/skip-rule.ts";

// db.ts orderedRealPlays() — the ordered plays⋈tracks fetch the gap math runs over.
// Backfill rows are excluded in the WHERE and skips are excluded AFTER the gap chain, both
// exactly as the store does it — this clone had drifted (neither filter) and the check was
// comparing a filtered stored value against an unfiltered recomputation (audit 2026-08-19, T1.5).
const PLAYS_ORDERED_SQL = `
  SELECT p.id AS id, p.played_at AS playedAt, p.track_id AS trackId,
         t.duration_ms AS durationMs, p.skipped AS skipped
  FROM plays p LEFT JOIN tracks t ON t.id = p.track_id
  WHERE (p.context_type IS NULL OR p.context_type <> 'backfill')
  ORDER BY p.played_at ASC, p.track_id ASC`;

// db.ts recomputeUniqueSongCount() — the GROUP BY (artist, title) scan with its per-song count,
// whose sum is `members` (7842e30c); `n` counts the user's own playlists plus Liked Songs (call 25 C,
// lane 72720). checkUniqueSongCount compares `n` only.
// tests/lane70948-verify-derived-unique-copy.test.ts pins this text to db.ts's.
const UNIQUE_SONG_SQL = `
  SELECT COUNT(CASE WHEN mine = 1 THEN 1 END) AS n, coalesce(sum(k), 0) AS members,
            coalesce(sum(j), 0) - coalesce(sum(k), 0) AS saved FROM (
       SELECT lower(t.artist) AS a, lower(t.name) AS m, COUNT(x.pid) AS k, COUNT(*) AS j, MAX(x.mine) AS mine
       FROM (
         SELECT pt.track_id AS tid, pt.playlist_id AS pid,
                CASE WHEN (SELECT value FROM meta WHERE key = 'me_id') IS NULL THEN 1
                     ELSE EXISTS (SELECT 1 FROM playlists p WHERE p.id = pt.playlist_id
                                  AND p.owner_id = (SELECT value FROM meta WHERE key = 'me_id')) END AS mine
         FROM playlist_tracks pt
         UNION ALL
         SELECT s.track_id, NULL, 1 FROM saved_tracks s
       ) x JOIN tracks t ON t.id = x.tid
       GROUP BY a, m
     )`;

// MUST MATCH src/lib/db.ts ORPHAN_PREDICATE — a mismatch here is exactly what this script
// exists to catch.
const ORPHAN_PREDICATE = `
  CASE WHEN p.context_type = 'playlist' AND p.context_uri IS NOT NULL
            AND EXISTS (SELECT 1 FROM playlist_tracks pl
                        WHERE pl.playlist_id = replace(p.context_uri, 'spotify:playlist:', ''))
            AND NOT EXISTS (
              SELECT 1 FROM tracks me CROSS JOIN tracks tm CROSS JOIN playlist_tracks plm
              WHERE me.id = p.track_id
                AND lower(tm.artist) = lower(me.artist) AND lower(tm.name) = lower(me.name)
                AND plm.track_id = tm.id
                AND plm.playlist_id = replace(p.context_uri, 'spotify:playlist:', ''))
       THEN 1 ELSE 0 END`;


// ── plumbing ──────────────────────────────────────────────────────────────────────────
const client = createClient({ url: URL_PRIMARY, authToken: AUTH, intMode: "number" });
await checkScriptDb(client, USER, URL_PRIMARY);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const rows = (res) => res.rows.map((r) => ({ ...r }));

async function getMeta(key) {
  const res = await client.execute({ sql: "SELECT value FROM meta WHERE key = ?", args: [key] });
  return res.rows[0] ? String(res.rows[0].value) : null;
}

async function setMeta(key, value) {
  await client.execute({
    sql: `INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    args: [key, value],
  });
}

// A check returns { name, status: "OK" | "FAIL" | "NOT-CACHED", detail, ids? }.
// `ids` (ctx_orphan only) narrows the race re-check to the rows that disagreed.

async function checkAllTimeStats() {
  const stored = await getMeta("alltime_stats");
  const live = allTimeStats(rows(await client.execute(PLAYS_ORDERED_SQL)));
  const shown = `plays=${live.plays} uniqueTracks=${live.uniqueTracks} durationMs=${live.durationMs} since=${live.since}`;
  if (stored === null) {
    // getAllTimeStats() computes on demand when the key is absent, so this is a legitimate
    // cold state, not a wrong answer.
    return { name: "alltime_stats", status: "NOT-CACHED", detail: `no meta row; recomputed ${shown}` };
  }
  let parsed;
  try {
    parsed = JSON.parse(stored);
  } catch {
    return { name: "alltime_stats", status: "FAIL", detail: `stored value is not JSON: ${stored}` };
  }
  const diffs = ["plays", "uniqueTracks", "durationMs", "since"]
    .filter((k) => live[k] !== (parsed[k] ?? null))
    .map((k) => `${k}: recomputed=${live[k]} stored=${parsed[k] ?? null}`);
  return diffs.length
    ? { name: "alltime_stats", status: "FAIL", detail: diffs.join(" | ") }
    : { name: "alltime_stats", status: "OK", detail: shown };
}

async function checkUniqueSongCount() {
  const stored = await getMeta("unique_song_count");
  const res = await client.execute(UNIQUE_SONG_SQL);
  const live = res.rows[0] ? Number(res.rows[0].n) : 0;
  if (stored === null) {
    // getUniqueSongCount() returns 0 and Home falls back to the raw sum until it's cached.
    return { name: "unique_song_count", status: "NOT-CACHED", detail: `no meta row; recomputed ${live}` };
  }
  // Stored as {n, seq} since 2026-08-19 (seq-aware staleness); plain numbers predate that.
  let storedN;
  try {
    // JSON.parse("3") is 3, not a throw, so a plain number is read here (finding 71254-4, lane 71284).
    const p = JSON.parse(stored);
    storedN = typeof p === "number" ? p : Number(p.n) || 0;
  } catch {
    storedN = Number(stored) || 0;
  }
  return storedN === live
    ? { name: "unique_song_count", status: "OK", detail: `${live}` }
    : {
        name: "unique_song_count",
        status: "FAIL",
        detail: `recomputed=${live} stored=${storedN} (raw ${JSON.stringify(stored)})`,
      };
}

async function checkCtxOrphan(onlyIds = null) {
  const where = onlyIds ? `WHERE p.id IN (${onlyIds.map(() => "?").join(",")})` : "";
  const res = await client.execute({
    sql: `SELECT p.id AS id, p.ctx_orphan AS stored, (${ORPHAN_PREDICATE}) AS live
          FROM plays p ${where} ORDER BY p.id`,
    args: onlyIds ?? [],
  });
  let nulls = 0;
  const bad = [];
  for (const r of rows(res)) {
    // A stored NULL means "not computed yet" (pre-backfill / pre-column plays). db.ts reads it
    // as non-orphan by design, so it is informational here, never a failure.
    if (r.stored === null) {
      nulls++;
      continue;
    }
    if (Number(r.stored) !== Number(r.live)) {
      bad.push({ id: Number(r.id), stored: Number(r.stored), live: Number(r.live) });
    }
  }
  const scope = onlyIds ? `${res.rows.length} re-checked plays` : `${res.rows.length} plays`;
  const nullNote = `(NULLs: ${nulls}${nulls ? " — not computed yet, informational" : ""})`;
  return bad.length
    ? {
        name: "ctx_orphan",
        status: "FAIL",
        detail: `${bad.length} of ${scope} disagree with the live predicate ${nullNote}; examples: ${bad
          .slice(0, 5)
          .map((b) => `id=${b.id} stored=${b.stored} live=${b.live}`)
          .join(", ")}`,
        ids: bad.map((b) => b.id),
      }
    : { name: "ctx_orphan", status: "OK", detail: `${scope} agree ${nullNote}` };
}

// plays.skipped — every real play's stored verdict against the rule, ruled from its
// predecessor (skip-rule.ts isSkip). A stored NULL is a play a recompute hasn't reached yet:
// informational, never a failure.
async function checkSkipped() {
  const all = rows(await client.execute(PLAYS_ORDERED_SQL));
  let nulls = 0;
  const bad = [];
  for (let i = 0; i < all.length; i++) {
    const r = all[i];
    if (r.skipped === null) {
      nulls++;
      continue;
    }
    const live = isSkip(i > 0 ? all[i - 1].playedAt : null, r.playedAt, r.durationMs);
    if (Number(r.skipped) !== live) bad.push({ id: Number(r.id), stored: Number(r.skipped), live });
  }
  const nullNote = `(NULLs: ${nulls}${nulls ? " — not ruled yet, informational" : ""})`;
  return bad.length
    ? {
        name: "skipped",
        status: "FAIL",
        detail: `${bad.length} of ${all.length} plays disagree with the rule ${nullNote}; examples: ${bad
          .slice(0, 5)
          .map((b) => `id=${b.id} stored=${b.stored} live=${b.live}`)
          .join(", ")}`,
      }
    : { name: "skipped", status: "OK", detail: `${all.length} plays agree ${nullNote}` };
}

// plays.listened_ms (multi-user PLAN §8.3, P2): every real play's stored value against
// skip-rule.ts listenedMs over the chain checkSkipped walks. As with a skip verdict, a NULL here
// is pending: an OK that names its count, and a wrong value is the FAIL (an import leaves its plays
// pending until the next pass rules them; finding 71480-1, decided by lane 71590, lane 71530; it was
// a FAIL before). P2's fill (scripts/fill-listened-ms.mjs, PLAN §11.3) must still leave none, and a
// pending row is one the stored totals leave out. A database without the column is P2's fill not yet run.
async function hasListenedColumn() {
  const info = await client.execute("PRAGMA table_info(plays)");
  return info.rows.some((r) => String(r.name) === "listened_ms");
}

const NO_COLUMN = "no listened_ms column (P2's fill has not run: scripts/fill-listened-ms.mjs)";

async function checkListenedMs() {
  if (!(await hasListenedColumn())) return { name: "listened_ms", status: "NOT-CACHED", detail: NO_COLUMN };
  const res = await client.execute(`
    SELECT p.played_at AS playedAt, p.track_id AS trackId, t.duration_ms AS durationMs, p.listened_ms AS stored
    FROM plays p LEFT JOIN tracks t ON t.id = p.track_id
    WHERE (p.context_type IS NULL OR p.context_type <> 'backfill')
    ORDER BY p.played_at ASC, p.track_id ASC`);
  const all = rows(res);
  let pending = 0;
  const bad = [];
  for (let i = 0; i < all.length; i++) {
    const r = all[i];
    if (r.stored === null) {
      pending++;
      continue;
    }
    const live = listenedMs(i > 0 ? all[i - 1].playedAt : null, r.playedAt, r.durationMs);
    if (Number(r.stored) !== live) bad.push({ at: r.playedAt, track: r.trackId, stored: Number(r.stored), live });
  }
  const shown = bad
    .slice(0, 5)
    .map((b) => `played_at=${b.at} track=${b.track} stored=${b.stored} live=${b.live}`)
    .join(", ");
  const parts = [];
  if (bad.length) parts.push(`${bad.length} of ${all.length} plays disagree with the chain; examples: ${shown}`);
  if (pending) parts.push(`${pending} pending (NULL) of ${all.length} plays`);
  return bad.length
    ? { name: "listened_ms", status: "FAIL", detail: parts.join(" | ") }
    : { name: "listened_ms", status: "OK", detail: [`${all.length - pending} plays agree`, ...parts].join(" | ") };
}

// SUM(listened_ms) over counted plays (real, not skipped) against meta.alltime_stats.durationMs
// (PLAN §11.3 step 5). No alltime_stats row is the cold state checkAllTimeStats names too.
// A pending verdict (skipped NULL) counts, as it does in the totals (skip-rule.ts allTimeStats
// drops only skipped = 1; lane 71480 found `skipped = 0` here leaving such a play out). db.ts
// ALLTIME_RECOMPUTE_SQL counts `skipped = 0` only; lane 71590 kept this predicate (finding 71492-1).
// The sum and the stored totals are read in one batch, one snapshot (lane 71492, Codex review item 5):
// read in two statements, a harvest landing between them (a play and the totals that count it, one
// commit) made a consistent store FAIL, again on the re-check when the harvests kept coming.
async function checkListenedSum() {
  if (!(await hasListenedColumn())) return { name: "listened_ms_sum", status: "NOT-CACHED", detail: NO_COLUMN };
  const [res, metaRes] = await client.batch(
    [
      `SELECT coalesce(SUM(listened_ms), 0) AS s, COUNT(*) AS n, COUNT(listened_ms) AS ruled FROM plays
       WHERE (context_type IS NULL OR context_type <> 'backfill') AND (skipped IS NULL OR skipped = 0)`,
      "SELECT value FROM meta WHERE key = 'alltime_stats'",
    ],
    "read",
  );
  const sum = Number(res.rows[0].s);
  const counted = `over ${Number(res.rows[0].n)} counted plays (${Number(res.rows[0].n) - Number(res.rows[0].ruled)} NULL)`;
  const stored = metaRes.rows[0] ? String(metaRes.rows[0].value) : null;
  if (stored === null) {
    return { name: "listened_ms_sum", status: "NOT-CACHED", detail: `no alltime_stats row; SUM(listened_ms)=${sum} ${counted}` };
  }
  let durationMs;
  try {
    durationMs = JSON.parse(stored).durationMs ?? null;
  } catch {
    return { name: "listened_ms_sum", status: "FAIL", detail: `alltime_stats is not JSON: ${stored}` };
  }
  return sum === durationMs
    ? { name: "listened_ms_sum", status: "OK", detail: `SUM(listened_ms)=${sum} = alltime_stats.durationMs ${counted}` }
    : {
        name: "listened_ms_sum",
        status: "FAIL",
        detail: `SUM(listened_ms)=${sum} ${counted} | alltime_stats.durationMs stored=${durationMs}`,
      };
}

const CHECKS = {
  alltime_stats: () => checkAllTimeStats(),
  unique_song_count: () => checkUniqueSongCount(),
  ctx_orphan: () => checkCtxOrphan(),
  skipped: () => checkSkipped(),
  listened_ms: () => checkListenedMs(),
  listened_ms_sum: () => checkListenedSum(),
};

/** Run the named checks (all of them by default) and print one line each.
 *  `recheck`: on a mismatch, wait and re-check that one value once before calling it a
 *  failure — a sync may have been mid-flight between the stored read and the recompute.
 *  Returns { ok, results }. */
async function verify({ only = null, recheck = true, indent = "" } = {}) {
  const names = only ?? Object.keys(CHECKS);
  const results = [];
  for (const name of names) {
    let r = await CHECKS[name]();
    if (r.status === "FAIL" && recheck) {
      console.log(`${indent}${name.padEnd(17)} MISMATCH — re-checking in ${RACE_RECHECK_MS}ms (write may have been in flight)`);
      await sleep(RACE_RECHECK_MS);
      r = name === "ctx_orphan" && r.ids ? await checkCtxOrphan(r.ids) : await CHECKS[name]();
    }
    console.log(`${indent}${r.name.padEnd(17)} ${r.status.padEnd(10)} ${r.detail}`);
    results.push(r);
  }
  return { ok: results.every((r) => r.status !== "FAIL"), results };
}

// ── demo: prove the verifier fails on injected corruption ─────────────────────────────
class DemoStop extends Error {}

// Restores registered by each corruption, replayed from main()'s finally as a crash backstop.
const restoreQueue = [];

/** Corrupt one stored value, confirm the verifier catches it, restore the saved original,
 *  and confirm the restore by re-reading. The restore also runs from the caller's finally,
 *  so a crash mid-check cannot leave the corruption in place. */
async function corruptionCase({ step, name, describe, original, corrupt, restore, reread, expect }) {
  let restored = false;
  const doRestore = async () => {
    if (restored) return;
    await restore();
    restored = true;
  };
  restoreQueue.push(doRestore);
  console.log(`\n[demo ${step}] corrupt ${describe}`);
  const t0 = Date.now();
  await corrupt();
  try {
    // Race re-check off here: the cause is known, and the corrupted window must stay short
    // (the deployed site reads these values).
    const { results } = await verify({ only: [name], recheck: false, indent: "  " });
    const r = results[0];
    if (r.status !== "FAIL") throw new DemoStop(`[demo ${step}] verifier did NOT catch the corruption — it is not doing its job`);
    if (expect && !expect(r)) throw new DemoStop(`[demo ${step}] verifier failed but not with the expected diff: ${r.detail}`);
    console.log(`  caught: FAIL named ${name}`);
  } finally {
    await doRestore();
    const now = await reread();
    const ms = Date.now() - t0;
    const match = now === original;
    console.log(`  restored: re-read ${JSON.stringify(now)} vs original ${JSON.stringify(original)} -> ${match ? "MATCH" : "MISMATCH"} (corrupted window ${ms}ms)`);
    if (!match) throw new Error(`[demo ${step}] RESTORE FAILED for ${name} — stored value is not the original`);
  }
}

async function demo() {
  console.log("[demo a] clean verification (must pass before any corruption)");
  const clean = await verify({ indent: "  " });
  if (!clean.ok) {
    throw new DemoStop(
      "[demo a] clean verification FAILED — that is a real mismatch in the live data, not a demo artifact. Stopping before corrupting anything; the FAIL line above is the finding.",
    );
  }
  console.log("[demo a] PASS");

  // (b) meta.alltime_stats — plays + 1. Shortest possible window: the deployed site reads it.
  const atOriginal = await getMeta("alltime_stats");
  if (atOriginal === null) throw new DemoStop("[demo b] meta.alltime_stats is absent — nothing to corrupt");
  const atBumped = JSON.stringify({ ...JSON.parse(atOriginal), plays: JSON.parse(atOriginal).plays + 1 });
  await corruptionCase({
    step: "b",
    name: "alltime_stats",
    describe: `meta.alltime_stats plays ${JSON.parse(atOriginal).plays} -> ${JSON.parse(atBumped).plays}`,
    original: atOriginal,
    corrupt: () => setMeta("alltime_stats", atBumped),
    restore: () => setMeta("alltime_stats", atOriginal), // the EXACT original string
    reread: () => getMeta("alltime_stats"),
    expect: (r) => /\bplays:/.test(r.detail),
  });

  // (c) one plays.ctx_orphan — flip the newest non-NULL flag. Only the derived column is
  // written; track_id / played_at / context_* are never touched.
  const pick = rows(
    await client.execute(
      "SELECT id, ctx_orphan AS flag FROM plays WHERE ctx_orphan IS NOT NULL ORDER BY played_at DESC LIMIT 1",
    ),
  )[0];
  if (!pick) throw new DemoStop("[demo c] no play has a non-NULL ctx_orphan — nothing to corrupt");
  const readFlag = async () => {
    const r = await client.execute({ sql: "SELECT ctx_orphan AS flag FROM plays WHERE id = ?", args: [pick.id] });
    return r.rows[0] ? Number(r.rows[0].flag) : null;
  };
  await corruptionCase({
    step: "c",
    name: "ctx_orphan",
    describe: `plays.ctx_orphan for id=${pick.id} (newest non-NULL): ${Number(pick.flag)} -> ${1 - Number(pick.flag)}`,
    original: Number(pick.flag),
    corrupt: () =>
      client.execute({ sql: "UPDATE plays SET ctx_orphan = 1 - ctx_orphan WHERE id = ?", args: [pick.id] }),
    restore: () =>
      client.execute({ sql: "UPDATE plays SET ctx_orphan = ? WHERE id = ?", args: [Number(pick.flag), pick.id] }),
    reread: readFlag,
    expect: (r) => (r.ids ?? []).includes(pick.id) && r.detail.includes(`id=${pick.id}`),
  });

  // (d) meta.unique_song_count — + 1.
  const usOriginal = await getMeta("unique_song_count");
  if (usOriginal === null) throw new DemoStop("[demo d] meta.unique_song_count is absent — nothing to corrupt");
  // The value is {n, seq} JSON (see checkUniqueSongCount): bump n inside it, as (b) does.
  const usN = JSON.parse(usOriginal).n;
  const usBumped = JSON.stringify({ ...JSON.parse(usOriginal), n: usN + 1 });
  await corruptionCase({
    step: "d",
    name: "unique_song_count",
    describe: `meta.unique_song_count n ${usN} -> ${usN + 1}`,
    original: usOriginal,
    corrupt: () => setMeta("unique_song_count", usBumped),
    restore: () => setMeta("unique_song_count", usOriginal), // the EXACT original string
    reread: () => getMeta("unique_song_count"),
    expect: (r) => new RegExp(`recomputed=\\d+ stored=${usN + 1} `).test(r.detail),
  });

  // (e) one plays.skipped — flip the newest ruled real play's verdict.
  const sk = rows(
    await client.execute(
      `SELECT id, skipped AS flag FROM plays
       WHERE skipped IS NOT NULL AND (context_type IS NULL OR context_type <> 'backfill')
       ORDER BY played_at DESC LIMIT 1`,
    ),
  )[0];
  if (!sk) throw new DemoStop("[demo e] no real play has a verdict — nothing to corrupt");
  await corruptionCase({
    step: "e",
    name: "skipped",
    describe: `plays.skipped for id=${sk.id} (newest ruled): ${Number(sk.flag)} -> ${1 - Number(sk.flag)}`,
    original: Number(sk.flag),
    corrupt: () => client.execute({ sql: "UPDATE plays SET skipped = 1 - skipped WHERE id = ?", args: [sk.id] }),
    restore: () =>
      client.execute({ sql: "UPDATE plays SET skipped = ? WHERE id = ?", args: [Number(sk.flag), sk.id] }),
    reread: async () => {
      const r = await client.execute({ sql: "SELECT skipped AS flag FROM plays WHERE id = ?", args: [sk.id] });
      return r.rows[0] ? Number(r.rows[0].flag) : null;
    },
    expect: (r) => r.detail.includes(`id=${sk.id}`),
  });

  console.log("\n[demo f] final clean verification (must pass — everything restored)");
  const final = await verify({ indent: "  " });
  if (!final.ok) throw new Error("[demo f] final verification FAILED — the data is not back to its original state");
  console.log("[demo f] PASS");
  console.log("\ndemo: verifier failed on all 4 injected corruptions and passes on clean data");
}

// ── main ──────────────────────────────────────────────────────────────────────────────
let exitCode = 0;
try {
  if (DEMO) {
    await demo();
  } else {
    const { ok } = await verify();
    if (!ok) {
      console.log("\nFAIL: a stored derived value disagrees with the source data (see above).");
      exitCode = 1;
    }
  }
} catch (err) {
  console.error(`\n${err instanceof DemoStop ? "STOPPED" : "ERROR"}: ${err.message}`);
  exitCode = 1;
} finally {
  // Belt and braces: every corruption is already restored inline, but a throw between the
  // write and that restore must not leave the live DB corrupted.
  for (const r of restoreQueue.reverse()) {
    try {
      await r();
    } catch (e) {
      console.error(`RESTORE ERROR (manual fix needed): ${e.message}`);
      exitCode = 1;
    }
  }
  client.close();
}
process.exit(exitCode);
