// Lane 70200 (finding 70146-6, from audit lane 70146's tests/lane70146-read-costs.test.ts rows
// 70146-6). Two full reads charged no reader. recomputeAllTimeStats (an ordered full plays
// scan with a tracks probe per real play: 1,000 + 950 = 1,950 on this store) was charged only
// at the sync route, as a term of every landed tick, whether or not its 10-minute gate let it
// run; its other callers (the daily heal, refreshAfterDurationArrivals, the library sync's
// maybeRecomputeAllTimeStats, a cold getAllTimeStats) charged nothing. getLibraryTracks (the
// Clean's library read, twice per Clean) reads every saved track and every membership with
// its probes (150 + 150 + 3 x 500 = 1,800 here) and charged nothing. READ_QUOTA.md's rule is
// to charge inside the read rather than at its call site. Store sizes are known by
// construction: plays 1,000 (300 skipped, 50 backfill, 750 with a context), tracks 210,
// 10 playlists owned by `me` with 50 members each, 150 saved tracks. Each charge is
// fire-and-forget (afterResponse runs at once outside a request), so each row waits for the
// reader's call count to move.
import { beforeAll, describe, expect, it } from "vitest";
import { ledgerAdd } from "@/lib/db";
import { allTimeRecomputeRows, ORPHAN_NEW_ONLY_ROWS, STEADY_SYNC_TICK_ROWS } from "@/lib/read-costs";
import { ownerStore } from "./owner-store";
import { q, store } from "./lane8111-helpers";

const owner = ownerStore();
const PLAYS = 1000;
const BACKFILL = 50;
const MEMBERS = 500;
const SAVED = 150;
const LIBRARY_ROWS = 200; // t000-t199: every saved track is also in a playlist

async function seed() {
  await owner.getLastSync(); // the open builds the schema
  const stmts: { sql: string; args: (string | number | null)[] }[] = [];
  const add = (sql: string, args: (string | number | null)[]) => void stmts.push({ sql, args });
  const id = (i: number) => `t${String(i).padStart(3, "0")}`;
  const track = "INSERT INTO tracks (id, name, artist, uri, duration_ms) VALUES (?,?,?,?,?)";
  for (let i = 0; i < 200; i++) add(track, [id(i), `S${i}`, `A${i % 50}`, `spotify:track:${id(i)}`, 200_000]);
  for (let i = 0; i < 10; i++) add(track, [`d${i}`, `S${i}`, `A${i % 50}`, `spotify:track:d${i}`, 200_000]);
  for (let i = 0; i < 10; i++) {
    add("INSERT INTO contexts (uri, name, type) VALUES (?,?,?)", [`spotify:playlist:PL${i}`, `PL ${i}`, "playlist"]);
    add("INSERT INTO contexts (uri, name, type) VALUES (?,?,?)", [`spotify:album:AL${i}`, null, "album"]);
    add("INSERT INTO playlists (id, name, owner_id, image, track_count, position) VALUES (?,?,?,?,?,?)", [
      `PL${i}`, `PL ${i}`, "me", null, 50, i,
    ]);
    for (let k = 0; k < 50; k++)
      add("INSERT INTO playlist_tracks (playlist_id, position, track_id) VALUES (?,?,?)", [`PL${i}`, k, id((i * 20 + k) % 200)]);
  }
  for (let i = 0; i < SAVED; i++)
    add("INSERT INTO saved_tracks (track_id, added_at, position) VALUES (?,?,?)", [id(i), "2026-10-01T00:00:00Z", i]);
  add("INSERT INTO meta (key, value) VALUES ('me_id', 'me')", []);
  const base = Date.parse("2026-11-01T00:00:00.000Z");
  for (let i = 0; i < PLAYS; i++) {
    const backfill = i % 20 === 5;
    const skipped = i % 10 <= 2 ? 1 : 0;
    const ctxUri = backfill ? null : i % 5 === 4 ? null : i % 2 === 0 ? `spotify:playlist:PL${i % 10}` : `spotify:album:AL${i % 10}`;
    const ctxType = backfill ? "backfill" : ctxUri === null ? null : ctxUri.includes("playlist") ? "playlist" : "album";
    add("INSERT INTO plays (track_id, played_at, context_type, context_uri, skipped, ctx_orphan) VALUES (?,?,?,?,?,0)", [
      id(i % 200), new Date(base + i * 36 * 60_000).toISOString(), ctxType, ctxUri, skipped,
    ]);
  }
  const c = store();
  await c.batch(stmts, "write");
  c.close();
}

async function ledger(reader: string): Promise<{ calls: number; rows: number }> {
  const r = await q(
    "SELECT coalesce(sum(calls), 0) AS calls, coalesce(sum(modeled_rows), 0) AS rows FROM usage_ledger WHERE reader = ?",
    [reader],
  );
  return { calls: Number(r[0].calls), rows: Number(r[0].rows) };
}

/** Wait up to 2 s for the reader's call count to move past `from`; the rows charged since. */
async function chargedSince(reader: string, from: { calls: number; rows: number }) {
  for (let i = 0; i < 100; i++) {
    const now = await ledger(reader);
    if (now.calls > from.calls) return { calls: now.calls - from.calls, rows: now.rows - from.rows };
    await new Promise((r) => setTimeout(r, 20));
  }
  return { calls: 0, rows: 0 };
}

/** Every reader's total, for a path that must charge nothing under any name. */
async function allReaders(): Promise<Record<string, number>> {
  const rows = await q("SELECT reader, sum(modeled_rows) AS rows FROM usage_ledger GROUP BY reader");
  return Object.fromEntries(rows.map((r) => [String(r.reader), Number(r.rows)]));
}

const settle = () => new Promise((r) => setTimeout(r, 400));
const n = async (sql: string) => Number((await q(sql))[0].n);
// The recompute's charge at this store's 1,000 plays rows (lane 70198's row count).
const RECOMPUTE = allTimeRecomputeRows(PLAYS);

/** The rows `alltime_recompute` was charged by one call of `run`. */
async function recomputeCharge(run: () => Promise<unknown>) {
  const from = await ledger("alltime_recompute");
  await run();
  return chargedSince("alltime_recompute", from);
}

beforeAll(async () => {
  await seed();
  await ledgerAdd("lane70200_open", 0); // opens the telemetry schema (usage_ledger) on the shared file
  expect(await n("SELECT COUNT(*) AS n FROM plays")).toBe(PLAYS);
  expect(await n("SELECT COUNT(*) AS n FROM plays WHERE context_type = 'backfill'")).toBe(BACKFILL);
  expect(await n("SELECT COUNT(*) AS n FROM playlist_tracks")).toBe(MEMBERS);
  expect(await n("SELECT COUNT(*) AS n FROM saved_tracks")).toBe(SAVED);
  // The daily context pass counts the plays rows into meta plays_rows, the size the linear
  // charges read (lane 70198); the unique-song recompute records the membership count.
  await owner.unresolvedContextUris();
  for (let i = 0; i < 100 && (await n("SELECT COUNT(*) AS n FROM meta WHERE key = 'plays_rows'")) === 0; i++)
    await new Promise((r) => setTimeout(r, 20));
  expect(await n("SELECT value AS n FROM meta WHERE key = 'plays_rows'")).toBe(PLAYS);
  await owner.recomputeUniqueSongCount();
  await owner.recomputeAllTimeStats();
  await settle();
});

describe("70146-6: recomputeAllTimeStats charges its own read, from every caller", () => {
  it("the daily heal's recomputeAllTimeStats charges 2 x 1,000 (its plan reads 1,950)", async () => {
    const got = await recomputeCharge(() => owner.recomputeAllTimeStats());
    console.log(`daily heal: alltime_recompute charged ${got.rows} in ${got.calls} call(s)`);
    expect(got).toEqual({ calls: 1, rows: RECOMPUTE });
  });
  it("a cold getAllTimeStats charges the recompute it runs", async () => {
    await q("DELETE FROM meta WHERE key = 'alltime_stats'");
    const got = await recomputeCharge(() => owner.getAllTimeStats());
    console.log(`cold getAllTimeStats: alltime_recompute charged ${got.rows}`);
    expect(got).toEqual({ calls: 1, rows: RECOMPUTE });
  });
  it("refreshAfterDurationArrivals charges the recompute it runs", async () => {
    const got = await recomputeCharge(() => owner.refreshAfterDurationArrivals());
    console.log(`refreshAfterDurationArrivals: alltime_recompute charged ${got.rows}`);
    expect(got).toEqual({ calls: 1, rows: RECOMPUTE });
  });
  // Lane 71482 (P2b): the 10-minute gate became meta.alltime_dirty; the recompute runs when it is set.
  it("the library sync's maybeRecomputeAllTimeStats charges it when alltime_dirty is set", async () => {
    await q("INSERT OR REPLACE INTO meta (key, value) VALUES ('alltime_dirty', '1')");
    const got = await recomputeCharge(() => owner.maybeRecomputeAllTimeStats());
    console.log(`maybeRecomputeAllTimeStats, alltime_dirty set: alltime_recompute charged ${got.rows}`);
    expect(got).toEqual({ calls: 1, rows: RECOMPUTE });
  });
  it("a landed sync tick is charged its steady cost and the bounded orphan pass, the recompute no longer", async () => {
    const from = await ledger("sync_tick_landed");
    await owner.ledgerSyncCall("sync_tick_landed", 1);
    const got = await chargedSince("sync_tick_landed", from);
    console.log(`landed tick charged ${got.rows}`);
    expect(got).toEqual({ calls: 1, rows: STEADY_SYNC_TICK_ROWS + ORPHAN_NEW_ONLY_ROWS });
  });
});

describe("70146-6: getLibraryTracks charges its own read", () => {
  it("one call charges 3 x 500 memberships + 2 x the 200 rows returned (its plan reads 1,800)", async () => {
    const from = await ledger("library_tracks");
    const rows = await owner.getLibraryTracks("nothing", "nothing");
    const got = await chargedSince("library_tracks", from);
    console.log(`getLibraryTracks returned ${rows.length}, library_tracks charged ${got.rows}`);
    expect(rows.length).toBe(LIBRARY_ROWS);
    expect(got).toEqual({ calls: 1, rows: 3 * MEMBERS + 2 * LIBRARY_ROWS });
  });
  it("a Clean's two reads are charged twice", async () => {
    const from = await ledger("library_tracks");
    await owner.getLibraryTracks("PL0", "PL 0");
    await owner.getLibraryTracks("PL0", "PL 0", ["PL1"]);
    await settle();
    const now = await ledger("library_tracks");
    console.log(`two getLibraryTracks calls: library_tracks calls ${from.calls} -> ${now.calls}`);
    expect(now.calls - from.calls).toBe(2);
  });
});

describe("controls: a read that does not run charges nothing", () => {
  it("a warm getAllTimeStats serves the cached totals and charges no reader", async () => {
    await owner.getAllTimeStats(); // cold or warm, it is warm after this
    await settle();
    const before = await allReaders();
    const stats = await owner.getAllTimeStats();
    await settle();
    const after = await allReaders();
    console.log(`warm getAllTimeStats: ${stats.plays} plays; ledger moved ${JSON.stringify(before) !== JSON.stringify(after)}`);
    expect(stats.plays).toBe(650);
    expect(after).toEqual(before);
  });
  it("maybeRecomputeAllTimeStats with alltime_dirty clear charges no reader", async () => {
    await owner.recomputeAllTimeStats(); // clears alltime_dirty (lane 71482; it stamped alltime_at before)
    await settle();
    const before = await allReaders();
    await owner.maybeRecomputeAllTimeStats();
    await settle();
    expect(await allReaders()).toEqual(before);
  });
  it("a steady sync tick is charged 159, as before", async () => {
    const from = await ledger("sync_tick_steady");
    await owner.ledgerSyncCall("sync_tick_steady", 0);
    const got = await chargedSince("sync_tick_steady", from);
    expect(got).toEqual({ calls: 1, rows: STEADY_SYNC_TICK_ROWS });
  });
});
