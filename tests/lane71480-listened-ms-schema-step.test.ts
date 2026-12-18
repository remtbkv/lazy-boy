// Lane 71480 (P2a): user-schema step 2 adds plays.listened_ms and idx_plays_listened_null
// (lane 71479's PLAN_LANES.md, Shared definitions "P2"). Additive and idempotent: a database at
// schema 1 with rows opens to schema 2 with the column NULL (pending) on every row; opening again
// changes nothing, including when the step re-runs on a database that already has the column, the
// order PLAN.md §11.3 gives (the fill script adds the column before the deploy that applies the
// step). Then the skip pass fills the pending column from the chain and keeps every stored verdict.
//
// Per-user files, as tests/isolation/open.test.ts and lane 70130's test do: the source database
// is A's, written through the app with F1 (tests/fixtures/history-f1.ts), then copied.
// (Lane 71525 added step 3, idx_plays_catalog: an open now raises schema_version to the code's
// version, CODE below, past 2; the steps after 2 leave plays as they were.)
import { copyFileSync } from "node:fs";
import path from "node:path";
import { createClient } from "@libsql/client";
import { beforeAll, describe, expect, it } from "vitest";
import { forUserAt, USER_SCHEMA_VERSION } from "@/lib/db";
import { A, useUserFiles } from "./isolation/user-dbs";
import { F1_PLAYS, f1CatalogSql, f1Play, f1Record } from "./fixtures/history-f1";

let dir = "";
const CODE = String(USER_SCHEMA_VERSION);
const fileOf = (db: string) => path.join(dir, `${db}.db`);
const INDEX_SQL =
  "CREATE INDEX idx_plays_listened_null ON plays (played_at) WHERE listened_ms IS NULL AND (context_type IS NULL OR context_type <> 'backfill')";

async function withDb<T>(db: string, fn: (c: ReturnType<typeof createClient>) => Promise<T>): Promise<T> {
  const c = createClient({ url: `file:${fileOf(db)}`, intMode: "number" });
  try {
    return await fn(c);
  } finally {
    c.close();
  }
}

// Schema 1's plays columns (scripts/phase1-meta-keys.mjs COLUMNS).
const V1_COLS = "SELECT id, track_id, played_at, context_type, context_uri, ctx_orphan, skipped FROM plays ORDER BY id";
const cols = (db: string) =>
  withDb(db, async (c) => (await c.execute("PRAGMA table_info(plays)")).rows.map((r) => String(r.name)));
const schemaVersion = (db: string) =>
  withDb(db, async (c) => {
    const r = await c.execute("SELECT key, value FROM meta WHERE key IN ('schema_version', 'min_reader')");
    return Object.fromEntries(r.rows.map((x) => [String(x.key), String(x.value)]));
  });
const indexSql = (db: string) =>
  withDb(db, async (c) => {
    const r = await c.execute("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'idx_plays_listened_null'");
    return r.rows[0] ? String(r.rows[0].sql) : null;
  });
/** Every plays row, every column, in id order; plus every meta row but schema_version. */
const dump = (db: string) =>
  withDb(db, async (c) => {
    const p = (await c.execute("SELECT * FROM plays ORDER BY id")).rows.map((r) => JSON.stringify(r));
    const m = (await c.execute("SELECT key, value FROM meta WHERE key <> 'schema_version' ORDER BY key")).rows.map((r) =>
      JSON.stringify(r),
    );
    const ix = (await c.execute("SELECT name, sql FROM sqlite_master WHERE type = 'index' ORDER BY name")).rows.map((r) =>
      JSON.stringify(r),
    );
    return { p, m, ix };
  });

/** Turn a copy of the source into a schema-1 database: no column, no index, schema_version 1. */
async function asSchema1(db: string): Promise<void> {
  copyFileSync(fileOf("src"), fileOf(db));
  const has = (await cols(db)).includes("listened_ms");
  await withDb(db, async (c) => {
    if (has) {
      await c.execute("DROP INDEX IF EXISTS idx_plays_listened_null");
      await c.execute("ALTER TABLE plays DROP COLUMN listened_ms");
    }
    await c.execute("INSERT OR REPLACE INTO meta (key, value) VALUES ('schema_version', '1')");
  });
}

beforeAll(async () => {
  dir = useUserFiles();
  const src = forUserAt(A, "src");
  for (const p of F1_PLAYS) await src.recordPlays([f1Record(p.label)]);
  await withDb("src", (c) => c.batch(f1CatalogSql(), "write"));
}, 60_000);

describe("71480: user-schema step 2 (plays.listened_ms)", () => {
  it("the code is at schema 2 or later; a database provisioned fresh has the column and the index", async () => {
    expect(USER_SCHEMA_VERSION).toBeGreaterThanOrEqual(2);
    expect(await cols("src")).toContain("listened_ms");
    expect(await indexSql("src")).toBe(INDEX_SQL);
    expect(await schemaVersion("src")).toEqual({ schema_version: CODE, min_reader: "1" });
  });

  it("a schema-1 database with rows opens to schema 2 with listened_ms NULL on every row", async () => {
    await asSchema1("v1");
    const before = await withDb("v1", async (c) => (await c.execute(V1_COLS)).rows.map((r) => JSON.stringify(r)));
    expect(before).toHaveLength(8);
    await forUserAt(A, "v1").getLastSync();
    expect(await schemaVersion("v1")).toEqual({ schema_version: CODE, min_reader: "1" });
    expect(await cols("v1")).toContain("listened_ms");
    expect(await indexSql("v1")).toBe(INDEX_SQL);
    const after = await withDb("v1", async (c) => (await c.execute("SELECT * FROM plays ORDER BY id")).rows);
    console.log(`71480 schema-1 open: ${after.length} rows, listened_ms ${JSON.stringify(after.map((r) => r.listened_ms))}`);
    expect(after.map((r) => r.listened_ms)).toEqual(Array(8).fill(null));
    // Every other column as it was.
    expect(await withDb("v1", async (c) => (await c.execute(V1_COLS)).rows.map((r) => JSON.stringify(r)))).toEqual(before);
  });

  it("opening twice changes nothing: again at schema 2, and with the step re-run over an existing column", async () => {
    await asSchema1("twice");
    await forUserAt(A, "twice").getLastSync();
    const once = await dump("twice");
    // A second open by a process that never opened it (a new name for the same file).
    copyFileSync(fileOf("twice"), fileOf("twice-again"));
    await forUserAt(A, "twice-again").getLastSync();
    expect(await dump("twice-again")).toEqual(once);
    expect((await schemaVersion("twice-again")).schema_version).toBe(CODE);
    // The column is already there while the database still says schema 1 (§11.3: the fill
    // script adds it before the deploy): the step runs again and must change nothing.
    copyFileSync(fileOf("twice"), fileOf("col-first"));
    await withDb("col-first", (c) => c.execute("UPDATE meta SET value = '1' WHERE key = 'schema_version'"));
    await expect(forUserAt(A, "col-first").getLastSync()).resolves.not.toThrow();
    expect(await dump("col-first")).toEqual(once);
    expect((await schemaVersion("col-first")).schema_version).toBe(CODE);
  });

  it("after the step, the next harvest's skip pass fills listened_ms from the chain and keeps every verdict", async () => {
    await asSchema1("filled");
    const store = forUserAt(A, "filled");
    await store.getLastSync();
    // The recently-played window re-delivered: nothing new, but its plays are pending.
    await store.recordPlays(F1_PLAYS.map((p) => f1Record(p.label)));
    const got = await withDb("filled", async (c) =>
      (await c.execute("SELECT played_at, context_type, skipped, listened_ms FROM plays ORDER BY played_at, track_id")).rows,
    );
    const real = got.filter((r) => r.context_type !== "backfill");
    console.log(`71480 filled after the step ${JSON.stringify(real.map((r) => [r.skipped, r.listened_ms]))}`);
    expect(real.map((r) => [r.played_at, r.skipped, r.listened_ms])).toEqual(
      F1_PLAYS.map((p) => [p.playedAt, f1Play(p.label).skipped, f1Play(p.label).listenedMs]),
    );
    expect(got.find((r) => r.context_type === "backfill")?.listened_ms).toBeNull();
    // Lane 71482 (P2b): the pass's fills set alltime_dirty and the same recordPlays call recomputes
    // the totals, which clears it (here it stayed '1').
    expect(
      await withDb("filled", async (c) => (await c.execute("SELECT value FROM meta WHERE key = 'alltime_dirty'")).rows[0]?.value),
    ).toBeUndefined();
  });
});
