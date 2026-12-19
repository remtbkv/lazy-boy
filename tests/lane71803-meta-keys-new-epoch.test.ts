// Lane 71803, finding 71802-10: the restore runbook (PLAN §12.5) writes a new store_epoch into a restored database,
// but phase1-meta-keys.mjs, the one script that names store_epoch, keeps a key already present, and a restored
// copy carries the old epoch. `--new-epoch` replaces it and leaves the other keys as they were.
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createClient } from "@libsql/client";
import { beforeAll, expect, it } from "vitest";
import { forUserAt } from "@/lib/db";
import { ownerUid } from "./owner-store";

const root = path.resolve(__dirname, "..");
let dir = "";
const url = (db: string) => `file:${path.join(dir, `${db}.db`)}`;

function run(db: string, ...args: string[]) {
  return spawnSync(process.execPath, [path.join(root, "scripts", "phase1-meta-keys.mjs"), ...args, "--db", url(db)], {
    cwd: root,
    encoding: "utf8",
    env: { ...process.env, OWNER_UID: ownerUid() },
  });
}

async function keys(db: string): Promise<Record<string, string>> {
  const c = createClient({ url: url(db) });
  const r = await c.execute(
    "SELECT key, value FROM meta WHERE key IN ('owner_uid', 'schema_version', 'min_reader', 'store_epoch')",
  );
  c.close();
  return Object.fromEntries(r.rows.map((x) => [String(x.key), String(x.value)]));
}

beforeAll(() => {
  dir = mkdtempSync(path.join(tmpdir(), "lazyboy-epoch-"));
});

it("--new-epoch replaces a restored database's store_epoch and keeps its other keys", async () => {
  process.env.STORE_URL_TEMPLATE = `file:${dir}/{db}.db`;
  await forUserAt(ownerUid(), "copy-src").setUserTzOffset(-240);
  copyFileSync(path.join(dir, "copy-src.db"), path.join(dir, "restored.db"));
  const before = await keys("restored");
  expect(before.store_epoch).toMatch(/^[a-z2-7]{12}$/);

  const dry = run("restored", "--user", ownerUid(), "--dry-run", "--new-epoch");
  expect(dry.status, dry.stderr).toBe(0);
  expect(Object.keys(JSON.parse(dry.stdout).write)).toEqual(["store_epoch"]);
  expect(await keys("restored")).toEqual(before);

  const r = run("restored", "--user", ownerUid(), "--apply", "--new-epoch");
  expect(r.status, r.stderr).toBe(0);
  const after = await keys("restored");
  expect(after.store_epoch).toMatch(/^[a-z2-7]{12}$/);
  expect(after.store_epoch).not.toBe(before.store_epoch);
  expect({ ...after, store_epoch: before.store_epoch }).toEqual(before);
  expect(await forUserAt(ownerUid(), "restored").storeEpoch()).toBe(after.store_epoch);
});

it("without --new-epoch a present store_epoch is kept", async () => {
  const before = await keys("restored");
  const r = run("restored", "--user", ownerUid(), "--apply");
  expect(r.status, r.stderr).toBe(0);
  expect(JSON.parse(r.stdout).write).toEqual({});
  expect(await keys("restored")).toEqual(before);
});
