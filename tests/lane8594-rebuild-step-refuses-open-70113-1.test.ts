// Lane 8594, finding 70113-1 (from lane 70113's rebuild-recipe test). db.ts's schema note says a
// rebuild step "also raises MIN_READER_WRITTEN, so the previous build refuses the database instead
// of misreading it", and PLAN.md §4.5 items 3, 5 and 6 say a database behind by a rebuild refuses
// that user until the migrate script runs. No rebuild step exists yet, so this file builds one the
// way the note says: it copies db.ts with USER_SCHEMA_VERSION 5, MIN_READER_WRITTEN 5 and a
// version-5 step of kind "rebuild" (it creates a marker table) into a temp dir and imports that
// copy. A local file keeps applying a rebuild itself (whether it should is Rem's call).
// (Lane 71480 moved the recipe from version 2 to 3: db.ts's own step 2 is additive, plays.listened_ms.
// A version-1 database is then behind by step 2, additive, and step 3, the rebuild.)
// (Lane 71525 moved it from version 3 to 4: db.ts's own step 3 is additive, idx_plays_catalog. A
// version-1 database is now behind by steps 2 and 3, additive, and step 4, the rebuild. feat/friends moved it to 5: step 4 is additive, playlists.is_public.)
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createClient } from "@libsql/client";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import * as main from "@/lib/db";
import { A, useUserFiles } from "./isolation/user-dbs";

type Db = typeof main;
let recipe: Db;
let dir = "";
let recipeDir = "";

beforeAll(async () => {
  dir = useUserFiles();
  let src = readFileSync(path.join(__dirname, "../src/lib/db.ts"), "utf8");
  const edits: [string, string][] = [
    ["export const USER_SCHEMA_VERSION = 4;", "export const USER_SCHEMA_VERSION = 5;"],
    ["const MIN_READER_WRITTEN = 1;", "const MIN_READER_WRITTEN = 5;"],
    [
      "    apply: (c) => migratePlaylistPublic(c),\n  },\n];",
      "    apply: (c) => migratePlaylistPublic(c),\n  },\n" +
        '  {\n    version: 5,\n    kind: "rebuild",\n' +
        '    apply: async (c) => {\n      await c.execute("CREATE TABLE IF NOT EXISTS rebuild_marker (n INTEGER)");\n    },\n  },\n];',
    ],
  ];
  for (const [from, to] of edits) {
    expect(src.split(from).length - 1, from).toBe(1); // db.ts still has the recipe's anchors
    src = src.replace(from, to);
  }
  recipeDir = mkdtempSync(path.join(tmpdir(), "lazyboy-recipe-"));
  const file = path.join(recipeDir, "db-recipe.ts");
  writeFileSync(file, src);
  // A fresh module graph for the copy: user-cache.ts refuses a cache name registered twice.
  vi.resetModules();
  recipe = (await import(file)) as Db;
  expect(recipe.USER_SCHEMA_VERSION).toBe(5);
});
// Remove the recipe's dir after this file's tests (finding 71003-1); useUserFiles removes its own.
afterAll(() => {
  if (recipeDir) rmSync(recipeDir, { recursive: true, force: true });
});

async function q(db: string, sql: string): Promise<Record<string, unknown>[]> {
  const c = createClient({ url: `file:${path.join(dir, `${db}.db`)}` });
  try {
    return (await c.execute(sql)).rows as unknown as Record<string, unknown>[];
  } finally {
    c.close();
  }
}

async function openKeys(db: string): Promise<Record<string, string>> {
  const rows = await q(db, "SELECT key, value FROM meta WHERE key IN ('owner_uid','schema_version','min_reader','store_epoch')");
  return Object.fromEntries(rows.map((r) => [String(r.key), String(r.value)]));
}

const v1 = { owner_uid: A, schema_version: "1", min_reader: "1", store_epoch: "eeeeeeeeeeee" };

describe("70113-1: a database behind by a rebuild step", () => {
  it("is refused on a remote database, production code included: it waits for the migrate script", () => {
    expect(recipe.openVerdict(v1, A, { local: false, mayApply: true })).toMatchObject({ kind: "refuse", code: "schema-behind" });
    expect(recipe.openVerdict(v1, A, { local: false, mayApply: false })).toMatchObject({ kind: "refuse", code: "schema-behind" });
  });

  it("applied on a local file, raises min_reader so the previous build refuses the rebuilt database", async () => {
    // A version-1 database: provision it with the recipe build, then put its keys back at 1.
    await recipe.forUserAt(A, "seed").getLastSync();
    await q("seed", "DROP TABLE IF EXISTS rebuild_marker");
    await q("seed", "UPDATE meta SET value = '1' WHERE key IN ('schema_version', 'min_reader')");
    copyFileSync(path.join(dir, "seed.db"), path.join(dir, "v1.db"));

    await recipe.forUserAt(A, "v1").getLastSync();
    const keys = await openKeys("v1");
    expect(keys.schema_version).toBe("5");
    expect(keys.min_reader).toBe("5");
    const previousBuild = recipe.openVerdict(keys, A, { local: false, mayApply: false, codeVersion: 3 });
    expect(previousBuild).toMatchObject({ kind: "refuse", code: "too-new" });
  });
});

describe("controls the fix leaves as they were", () => {
  it("a remote database behind by an additive step only is still applied by production code", () => {
    const behind = { ...v1, schema_version: "0" };
    expect(main.openVerdict(behind, A, { local: false, mayApply: true })).toEqual({ kind: "apply", from: 0 });
    expect(recipe.openVerdict({ ...v1, schema_version: "5", min_reader: "5" }, A, { local: false, mayApply: true })).toMatchObject({
      kind: "open",
    });
  });

  it("a local file behind by a rebuild step still applies it itself", async () => {
    expect(recipe.openVerdict(v1, A, { local: true, mayApply: true })).toEqual({ kind: "apply", from: 1 });
    await recipe.forUserAt(A, "local-seed").getLastSync();
    await q("local-seed", "DROP TABLE IF EXISTS rebuild_marker");
    await q("local-seed", "UPDATE meta SET value = '1' WHERE key IN ('schema_version', 'min_reader')");
    copyFileSync(path.join(dir, "local-seed.db"), path.join(dir, "local-v1.db"));
    await recipe.forUserAt(A, "local-v1").getLastSync(); // opens: a refusal would throw
    const marker = await q("local-v1", "SELECT COUNT(*) AS n FROM sqlite_master WHERE name = 'rebuild_marker'");
    expect(Number(marker[0].n)).toBe(1);
  });
});
