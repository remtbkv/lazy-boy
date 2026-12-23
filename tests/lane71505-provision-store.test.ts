// Lane 71505 (finding 71471-1): scripts/provision-store.mjs, README Deploy step 1. It turns an empty
// libsql database into one the app's open accepts as a REMOTE store (no "unprovisioned" refusal, no
// schema step left), a second run is a no-op, and a database that already holds rows is refused
// untouched. The script copies db.ts's schema statements (db.ts cannot be imported by plain node:
// "server-only", react, @/ aliases), so the copy is pinned here against db.ts's own provisioning
// of a local file. Every database is a `file:` URL under the test's temp dir; never a remote one.
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createClient } from "@libsql/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { forUserAt, openVerdict, USER_SCHEMA_VERSION, type OpenVerdict } from "@/lib/db";
import { ownerUid } from "./owner-store";

const root = path.resolve(__dirname, "..");
const SCRIPT = path.join(root, "scripts", "provision-store.mjs");
let dir = "";

const url = (db: string) => `file:${path.join(dir, `${db}.db`)}`;

function run(db: string, ...args: string[]) {
  return spawnSync(process.execPath, [SCRIPT, "--user", ownerUid(), ...args, "--db", url(db)], {
    cwd: root,
    encoding: "utf8",
    env: { ...process.env, OWNER_UID: ownerUid() },
  });
}

async function sql(db: string, statements: string): Promise<void> {
  const c = createClient({ url: url(db) });
  await c.executeMultiple(statements);
  c.close();
}

/** The open's one read (db.ts OPEN_READ); null when there is no meta table. */
async function openKeys(db: string): Promise<Record<string, string> | null> {
  const c = createClient({ url: url(db) });
  try {
    const r = await c.execute(
      "SELECT key, value FROM meta WHERE key IN ('owner_uid', 'schema_version', 'min_reader', 'store_epoch')",
    );
    return Object.fromEntries(r.rows.map((x) => [String(x.key), String(x.value)]));
  } catch (e) {
    if (/no such table:?\s*meta/i.test(String(e))) return null;
    throw e;
  } finally {
    c.close();
  }
}

/** The verdict settleOpen reaches for a non-file URL (db.ts:429-433, `local` false): no meta table
 *  is "unprovisioned", otherwise openVerdict with mayApply false (a dev server or script pointed at
 *  the remote store, the strictest case: no schema step may run). */
async function remoteVerdict(db: string): Promise<OpenVerdict> {
  const keys = await openKeys(db);
  if (keys === null) return { kind: "refuse", code: "unprovisioned", message: "the database has no meta table" };
  return openVerdict(keys, ownerUid(), { local: false, mayApply: false });
}

/** Every table, index and their DDL, as sqlite_master holds them. */
async function schema(db: string): Promise<string[]> {
  const c = createClient({ url: url(db) });
  const r = await c.execute(
    "SELECT type, name, tbl_name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name",
  );
  c.close();
  return r.rows.map((x) => `${x.type} ${x.name} ${x.tbl_name} ${x.sql}`);
}

beforeAll(() => {
  dir = mkdtempSync(path.join(tmpdir(), "lazyboy-provision-"));
  process.env.STORE_URL_TEMPLATE = `file:${dir}/{db}.db`;
});
afterAll(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
});

describe("provision-store.mjs", () => {
  it("an empty database is refused as unprovisioned before the script runs", async () => {
    expect(await schema("empty")).toEqual([]);
    expect(await remoteVerdict("empty")).toMatchObject({ kind: "refuse", code: "unprovisioned" });
  });

  it("--apply provisions an empty database: the remote open accepts it with no step left", async () => {
    const r = run("a", "--apply");
    expect(r.status, r.stderr).toBe(0);
    expect(JSON.parse(r.stdout)).toMatchObject({ host: "file", applied: true });
    expect(await schema("a")).toContain("table meta meta CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT)");
    const keys = await openKeys("a");
    expect(keys).toMatchObject({
      owner_uid: ownerUid(),
      schema_version: String(USER_SCHEMA_VERSION),
      min_reader: "1",
    });
    expect(keys!.store_epoch).toMatch(/^[a-z2-7]{12}$/);
    expect(await remoteVerdict("a")).toEqual({ kind: "open", epoch: keys!.store_epoch });
  });

  it("a second run is a no-op: same schema, same keys, nothing applied", async () => {
    expect(run("b", "--apply").status).toBe(0);
    const [schemaBefore, keysBefore] = [await schema("b"), await openKeys("b")];
    const r = run("b", "--apply");
    expect(r.status, r.stderr).toBe(0);
    expect(JSON.parse(r.stdout)).toMatchObject({ applied: false, state: "provisioned" });
    expect(await schema("b")).toEqual(schemaBefore);
    expect(await openKeys("b")).toEqual(keysBefore);
  });

  it("its schema is the one db.ts's own open provisions, at db.ts's version", async () => {
    expect(run("c", "--apply").status).toBe(0);
    // db.ts provisions a local file at its first open (db.ts:431-432 and the schema run after it).
    await forUserAt(ownerUid(), "ref").storeEpoch();
    expect(await schema("c")).toEqual(await schema("ref"));
    const [mine, ref] = [await openKeys("c"), await openKeys("ref")];
    expect({ v: mine!.schema_version, r: mine!.min_reader }).toEqual({ v: ref!.schema_version, r: ref!.min_reader });
    // And the app's own open on the script's database finds nothing to do.
    const before = await schema("c");
    expect(await forUserAt(ownerUid(), "c").storeEpoch()).toBe(mine!.store_epoch);
    expect(await schema("c")).toEqual(before);
  });

  it("a dry run reports and writes nothing", async () => {
    const r = run("dry", "--dry-run");
    expect(r.status, r.stderr).toBe(0);
    expect(JSON.parse(r.stdout)).toMatchObject({ applied: false, state: "empty" });
    expect(await schema("dry")).toEqual([]);
  });

  it("a database whose meta table holds data is refused untouched", async () => {
    await sql("held", "CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT); INSERT INTO meta VALUES ('library_seq', '7');");
    const before = await schema("held");
    const r = run("held", "--apply");
    expect(r.status).toBe(2);
    expect(r.stderr).toMatch(/meta/);
    expect(await schema("held")).toEqual(before);
    expect(await openKeys("held")).toEqual({});
  });

  it("a store with rows and no keys (pre-Phase-1) is refused untouched", async () => {
    await sql("old", "CREATE TABLE tracks (id TEXT PRIMARY KEY, name TEXT); INSERT INTO tracks VALUES ('t1', 'song');");
    const before = await schema("old");
    expect(run("old", "--apply").status).toBe(2);
    expect(await schema("old")).toEqual(before);
  });

  it("a database provisioned for another user is refused untouched", async () => {
    expect(run("other", "--apply").status).toBe(0);
    await sql("other", "UPDATE meta SET value = 'aaaaaaaaaaaa' WHERE key = 'owner_uid';");
    const before = await openKeys("other");
    const r = run("other", "--apply");
    expect(r.status).toBe(2);
    expect(r.stderr).toMatch(/aaaaaaaaaaaa/);
    expect(await openKeys("other")).toEqual(before);
  });
});
