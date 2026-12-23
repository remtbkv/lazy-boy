// Lane 71525, finding 71488-1 (Codex review item 16, P3): the catalog segment's rebuild read every plays row.
// segmentRange("catalog") filters on `p.context_type = 'backfill'`, which no index served, so the statement
// walked idx_plays_played_at over the whole table (EXPLAIN QUERY PLAN: `SCAN p USING INDEX idx_plays_played_at`).
// User-schema step 3 adds idx_plays_catalog, a partial index on plays (played_at) WHERE context_type = 'backfill':
// the planner may use a partial index only when the query's WHERE has a term matching the index's WHERE, and
// the catalog's term is that text with the alias, so the statement walks just the catalog rows, newest first,
// with no sort step. SQLite labels a walk of a whole index with no constraint on its columns SCAN, even when
// the index is partial, so the plan's step on plays reads `SCAN p USING INDEX idx_plays_catalog`; what this
// file pins is which index that step walks.
//
// Per-user files (tests/isolation/user-dbs.ts), each provisioned by the app's own open; the store is the
// seeded synthetic history of scripts/fixture-history.mjs written through the app's writers, plus three
// catalog rows of its own (two dated stamps and a skipped one). The statement is the one readHistorySegment
// sends, captured from the libSQL client, as lane 71488's scratch test did.
import { copyFileSync } from "node:fs";
import path from "node:path";
import { createClient } from "@libsql/client";
import { beforeAll, describe, expect, it, vi } from "vitest";

const sent: string[] = [];
vi.mock("@libsql/client", async (orig) => {
  const real = (await orig()) as typeof import("@libsql/client");
  return {
    ...real,
    createClient: (cfg: Parameters<typeof real.createClient>[0]) => {
      const c = real.createClient(cfg);
      const batch = c.batch.bind(c);
      c.batch = (async (stmts: Parameters<typeof batch>[0], mode?: Parameters<typeof batch>[1]) => {
        for (const s of stmts) sent.push(typeof s === "string" ? s : String((s as { sql: string }).sql));
        return batch(stmts, mode);
      }) as typeof c.batch;
      return c;
    },
  };
});

import { forUserAt, USER_SCHEMA_VERSION } from "@/lib/db";
import { generateHistory, writeHistory } from "../scripts/fixture-history.mjs";
import { A, useUserFiles } from "./isolation/user-dbs";

let dir = "";
const fileOf = (db: string) => path.join(dir, `${db}.db`);
const INDEX_SQL = "CREATE INDEX idx_plays_catalog ON plays (played_at) WHERE context_type = 'backfill'";

async function withDb<T>(db: string, fn: (c: ReturnType<typeof createClient>) => Promise<T>): Promise<T> {
  const c = createClient({ url: `file:${fileOf(db)}`, intMode: "number" });
  try {
    return await fn(c);
  } finally {
    c.close();
  }
}

const indexSql = (db: string) =>
  withDb(db, async (c) => {
    const r = await c.execute("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'idx_plays_catalog'");
    return r.rows[0] ? String(r.rows[0].sql) : null;
  });
const schemaVersion = (db: string) =>
  withDb(db, async (c) => String((await c.execute("SELECT value FROM meta WHERE key = 'schema_version'")).rows[0]?.value));
const plays = (db: string) =>
  withDb(db, async (c) => (await c.execute("SELECT * FROM plays ORDER BY id")).rows.map((r) => JSON.stringify(r)));

/** readHistorySegment("catalog") on `db`: its body and the plays statement it sent. */
async function readCatalog(db: string) {
  sent.length = 0;
  const body = await forUserAt(A, db).readHistorySegment("catalog");
  const sql = sent.filter((s) => s.includes("FROM plays p JOIN tracks t"));
  expect(sql).toHaveLength(1);
  return { body, sql: sql[0] };
}

const planOf = (db: string, sql: string) =>
  withDb(db, async (c) => (await c.execute(`EXPLAIN QUERY PLAN ${sql}`)).rows.map((r) => String(r.detail)));
/** The plan's steps on plays (alias p). */
const onPlays = (plan: string[]) => plan.filter((d) => /^(SCAN|SEARCH) p\b/.test(d));

// 60 catalog rows from the generator (at its sentinel stamp), the three below, and a month of real plays.
const SPEC = {
  months: [{ seg: "2026-09", plays: 400, distinct: 150, fresh: 150, skipped: 20 }],
  catalog: { rows: 60, identities: 58, shared: 4 },
};
const OWN_CATALOG: [string, string, number][] = [
  ["lane71525cat0000000001", "2026-09-14T08:00:00.000Z", 0], // dated inside the month: catalog only
  ["lane71525cat0000000002", "2025-01-02T00:00:00.000Z", 0],
  ["lane71525cat0000000003", "2025-01-03T00:00:00.000Z", 1], // skipped: never served
];

beforeAll(async () => {
  dir = useUserFiles();
  const store = forUserAt(A, "src");
  await store.getLastSync();
  await withDb("src", (c) =>
    c.batch(
      OWN_CATALOG.flatMap(([id, at, skipped]) => [
        {
          sql: `INSERT INTO tracks (id, name, artist, uri, album, album_image, duration_ms) VALUES (?, ?, ?, ?, 'L', NULL, 200000)`,
          args: [id, `Song ${id.slice(-1)}`, "Lane 71525", `spotify:track:${id}`],
        },
        {
          sql: `INSERT INTO plays (track_id, played_at, context_type, context_uri, ctx_orphan, skipped)
                VALUES (?, ?, 'backfill', NULL, 0, ?)`,
          args: [id, at, skipped],
        },
      ]),
      "write",
    ),
  );
  const c = createClient({ url: `file:${fileOf("src")}`, intMode: "number" });
  try {
    await writeHistory(store, c, generateHistory(SPEC, 71525));
  } finally {
    c.close();
  }
}, 60_000);

describe("71488-1: the catalog segment reads through idx_plays_catalog", () => {
  it("a database the app provisions has the partial index, and the catalog statement walks it, not plays", async () => {
    const { body, sql } = await readCatalog("src");
    // 60 + 3 catalog rows stored, the skipped one not served.
    expect(body?.plays).toHaveLength(62);
    const plan = await planOf("src", sql);
    console.log(`71525 catalog plan on a provisioned database: ${JSON.stringify(plan)}`);
    expect(await indexSql("src")).toBe(INDEX_SQL);
    expect(onPlays(plan)).toEqual(["SCAN p USING INDEX idx_plays_catalog"]);
    // The index's order is the statement's (played_at DESC, then rowid DESC): no sort step.
    expect(plan.filter((d) => d.includes("TEMP B-TREE"))).toEqual([]);
  });

  it("the catalog's rows are identical with and without the index; without it the statement walks every play", async () => {
    copyFileSync(fileOf("src"), fileOf("noidx"));
    await withDb("noidx", (c) => c.execute("DROP INDEX IF EXISTS idx_plays_catalog"));
    expect(await indexSql("noidx")).toBeNull();
    const withIdx = await readCatalog("src");
    const without = await readCatalog("noidx");
    expect(without.sql).toBe(withIdx.sql);
    expect(without.body).toEqual(withIdx.body);
    // Newest first: the September row, then the 60 at the generator's sentinel (2026-05-30), then January 2025.
    const minutes = (iso: string) => Math.floor(Date.parse(iso) / 60000);
    expect(withIdx.body?.plays.map((p) => p[1])).toEqual([
      minutes("2026-09-14T08:00:00.000Z"),
      ...Array(60).fill(minutes("2026-05-30T00:00:00.000Z")),
      minutes("2025-01-02T00:00:00.000Z"),
    ]);
    // Control: the same statement on the same rows without the index reads plays through the general index.
    const plan = await planOf("noidx", without.sql);
    console.log(`71525 catalog plan without the index: ${JSON.stringify(plan)}`);
    expect(onPlays(plan)).toEqual(["SCAN p USING INDEX idx_plays_played_at"]);
  });

  it("a database at schema 2 gains the index on its next open, with every plays row as it was", async () => {
    expect(USER_SCHEMA_VERSION).toBeGreaterThanOrEqual(3); // 4 since feat/friends (playlists.is_public)
    copyFileSync(fileOf("src"), fileOf("v2"));
    await withDb("v2", async (c) => {
      await c.execute("DROP INDEX IF EXISTS idx_plays_catalog");
      await c.execute("UPDATE meta SET value = '2' WHERE key = 'schema_version'");
    });
    const before = await plays("v2");
    expect(await indexSql("v2")).toBeNull();
    await forUserAt(A, "v2").getLastSync();
    expect(await schemaVersion("v2")).toBe(String(USER_SCHEMA_VERSION));
    expect(await indexSql("v2")).toBe(INDEX_SQL);
    expect(await plays("v2")).toEqual(before);
    const { sql } = await readCatalog("v2");
    expect(onPlays(await planOf("v2", sql))).toEqual(["SCAN p USING INDEX idx_plays_catalog"]);
    // Opening again (a new name for the same file, so the open runs) changes nothing.
    copyFileSync(fileOf("v2"), fileOf("v2-again"));
    await withDb("v2-again", (c) => c.execute("UPDATE meta SET value = '2' WHERE key = 'schema_version'"));
    await forUserAt(A, "v2-again").getLastSync();
    expect(await indexSql("v2-again")).toBe(INDEX_SQL);
    expect(await plays("v2-again")).toEqual(before);
  });
});
