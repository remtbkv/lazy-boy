// Lane 70433: rows that pin scripts/phase1-meta-keys.mjs against the hand mutants
// tests/phase1-meta-keys.test.ts lets through. Same harness as that file: the script runs as a
// child process against throwaway copies of a store the app itself made (forUserAt), with
// --db naming the copy; nothing else is opened.
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createClient } from "@libsql/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { forUserAt } from "@/lib/db";
import { ownerUid } from "./owner-store";

const root = path.resolve(__dirname, "..");
let dir = "";

const file = (db: string) => path.join(dir, `${db}.db`);
const url = (db: string) => `file:${file(db)}`;

function runArgs(args: string[], env: Record<string, string | undefined> = {}) {
  return spawnSync(process.execPath, [path.join(root, "scripts", "phase1-meta-keys.mjs"), ...args], {
    cwd: root,
    encoding: "utf8",
    env: { ...process.env, OWNER_UID: ownerUid(), ...env },
  });
}
const run = (db: string, ...args: string[]) => runArgs([...args, "--db", url(db)]);

async function sql(db: string, statements: string): Promise<void> {
  const c = createClient({ url: url(db) });
  await c.executeMultiple(statements);
  c.close();
}

async function keys(db: string): Promise<Record<string, string>> {
  const c = createClient({ url: url(db) });
  const r = await c.execute(
    "SELECT key, value FROM meta WHERE key IN ('owner_uid', 'schema_version', 'min_reader', 'store_epoch')",
  );
  c.close();
  return Object.fromEntries(r.rows.map((x) => [String(x.key), String(x.value)]));
}

// The tables schema 1 is made of (db.ts CORE_SCHEMA); their columns and indexes are read from
// a store the app made, not from the script.
const SCHEMA1_TABLES = ["tracks", "plays", "contexts", "meta", "playlists", "playlist_tracks", "saved_tracks"];
// What the app's later additive steps add on those tables, which schema 1 (the script's check)
// does not have: step 2, plays.listened_ms and its index (lane 71480); step 3, idx_plays_catalog
// (lane 71525).
const AFTER_SCHEMA1_COLS = ["plays.listened_ms", "playlists.is_public", "playlists.is_collab"];
const AFTER_SCHEMA1_INDEXES = ["idx_plays_listened_null", "idx_plays_catalog"];

/** A store as it is before Phase 1, made once by the app: the whole schema, none of the four keys. */
async function makeSource(): Promise<void> {
  process.env.STORE_URL_TEMPLATE = `file:${dir}/{db}.db`;
  const s = forUserAt(ownerUid(), "src-app");
  await s.setUserTzOffset(-240);
  copyFileSync(file("src-app"), file("src"));
  await sql("src", "DELETE FROM meta WHERE key IN ('owner_uid', 'schema_version', 'min_reader', 'store_epoch');");
}
const copyOf = (db: string) => copyFileSync(file("src"), file(db));

beforeAll(async () => {
  dir = mkdtempSync(path.join(tmpdir(), "lazyboy-70433-"));
  await makeSource();
});
// Remove this file's temp dirs after its tests (finding 71003-1).
afterAll(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
});

describe("phase1-meta-keys.mjs: the schema-1 check covers every column and index the app makes", () => {
  it("a store missing any one schema-1 column is refused, the column named, nothing written (P8, P12)", async () => {
    const c = createClient({ url: url("src") });
    const cols: [string, string][] = [];
    for (const t of SCHEMA1_TABLES) {
      const info = await c.execute(`PRAGMA table_info(${t})`);
      for (const r of info.rows) {
        if (!AFTER_SCHEMA1_COLS.includes(`${t}.${String(r.name)}`)) cols.push([t, String(r.name)]);
      }
    }
    c.close();
    expect(cols.length).toBeGreaterThan(20);
    const passed: string[] = [];
    for (const [t, col] of cols) {
      const db = `col-${t}-${col}`;
      copyOf(db);
      await sql(db, `ALTER TABLE ${t} RENAME COLUMN ${col} TO ${col}_gone;`);
      const r = run(db, "--user", ownerUid(), "--apply");
      if (r.status !== 2 || !r.stderr.includes(`${t}.${col}`)) passed.push(`${t}.${col} (exit ${r.status})`);
    }
    expect(passed).toEqual([]);
  }, 120_000);

  it("a store missing any one of the app's indexes on those tables is refused, the index named (P10, P11)", async () => {
    const c = createClient({ url: url("src") });
    const idx = await c.execute(
      `SELECT name FROM sqlite_master WHERE type = 'index' AND name NOT LIKE 'sqlite_autoindex_%'
       AND tbl_name IN (${SCHEMA1_TABLES.map((t) => `'${t}'`).join(", ")})`,
    );
    c.close();
    const names = idx.rows.map((r) => String(r.name)).filter((n) => !AFTER_SCHEMA1_INDEXES.includes(n));
    expect(names.length).toBe(8);
    const passed: string[] = [];
    for (const name of names) {
      const db = `idx-${name}`;
      copyOf(db);
      await sql(db, `DROP INDEX ${name};`);
      const r = run(db, "--user", ownerUid(), "--apply");
      if (r.status !== 2 || !r.stderr.includes(`index ${name}`)) passed.push(`${name} (exit ${r.status})`);
      expect(await keys(db)).toEqual({});
    }
    expect(passed).toEqual([]);
  }, 60_000);
});

describe("phase1-meta-keys.mjs: arguments and what it prints", () => {
  it("--db given first is the database it opens, not TURSO_DATABASE_URL (P15)", async () => {
    copyOf("dbfirst");
    copyOf("envdb");
    const r = runArgs(["--db", url("dbfirst"), "--user", ownerUid(), "--apply"], { TURSO_DATABASE_URL: url("envdb") });
    expect(r.status, r.stderr).toBe(0);
    expect(Object.keys(await keys("dbfirst")).sort()).toEqual(["min_reader", "owner_uid", "schema_version", "store_epoch"]);
    expect(await keys("envdb")).toEqual({});
  });

  it("a second --apply reports applied: false, having written nothing (P7)", async () => {
    copyOf("twice");
    expect(run("twice", "--user", ownerUid(), "--apply").status).toBe(0);
    const again = run("twice", "--user", ownerUid(), "--apply");
    expect(again.status, again.stderr).toBe(0);
    const out = JSON.parse(again.stdout);
    expect(out.write).toEqual({});
    expect(out.applied).toBe(false);
    expect(out.now).toBeUndefined();
  });

  it("store_epoch draws on all 32 letters of the alphabet, fresh per database (P16, P22)", async () => {
    copyOf("epoch");
    const epochs: string[] = [];
    for (let i = 0; i < 6; i++) {
      const r = run("epoch", "--user", ownerUid(), "--dry-run");
      expect(r.status, r.stderr).toBe(0);
      epochs.push(JSON.parse(r.stdout).write.store_epoch);
    }
    for (const e of epochs) expect(e).toMatch(/^[a-z2-7]{12}$/);
    expect(new Set(epochs).size).toBe(6);
    // 72 draws, each from the upper 16 letters with probability 1/2 at HEAD: none of them there
    // is a 2^-72 event, and certain when the draw is masked to the first 16.
    expect([...epochs.join("")].some((ch) => "qrstuvwxyz234567".includes(ch))).toBe(true);
  }, 60_000);
});
