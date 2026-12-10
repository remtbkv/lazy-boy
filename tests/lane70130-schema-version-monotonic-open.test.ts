// Lane 70130, finding 70113-2 (from lane 70113's store-open test). PLAN.md §4.5 item 3: a database
// ahead of the code by additive steps opens, so a rolled-back build keeps working. The open's
// schema_version write used to set the code's version whatever the stored one was, and openVerdict
// provisioned a local file before it checked min_reader: a file ahead with no store_epoch dropped
// to the code's version, and a rebuilt-ahead one was given an epoch and lowered before it was
// refused too-new. Known answers over per-user files, as tests/isolation/open.test.ts does; the
// controls hold the raise of a version behind and the provisioning of a file min_reader admits.
import { copyFileSync } from "node:fs";
import path from "node:path";
import { createClient } from "@libsql/client";
import { beforeAll, describe, expect, it } from "vitest";

import { forUserAt, openVerdict, USER_SCHEMA_VERSION } from "@/lib/db";
import { A, dumpDb, seedUser, useUserFiles } from "./isolation/user-dbs";

let dir = "";
beforeAll(() => {
  dir = useUserFiles();
});

const fileOf = (db: string) => path.join(dir, `${db}.db`);
// Seeded on first use by the file cases alone, so the pure openVerdict cases run (and fail) on
// their own.
let seeded: Promise<void> | undefined;
/** A copy of A's seeded database under a new name: a database this process has never opened. */
async function copySrcAs(to: string): Promise<void> {
  await (seeded ??= seedUser(forUserAt(A, "src"), "A"));
  copyFileSync(fileOf("src"), fileOf(to));
}
const local = { local: true, mayApply: true };
const ahead = String(USER_SCHEMA_VERSION + 1);

async function setKey(db: string, key: string, value: string | null): Promise<void> {
  const c = createClient({ url: `file:${fileOf(db)}` });
  if (value === null) await c.execute({ sql: "DELETE FROM meta WHERE key = ?", args: [key] });
  else await c.execute({ sql: "INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)", args: [key, value] });
  c.close();
}

async function keys(db: string): Promise<Record<string, string>> {
  const c = createClient({ url: `file:${fileOf(db)}` });
  const r = await c.execute(
    "SELECT key, value FROM meta WHERE key IN ('owner_uid', 'schema_version', 'min_reader', 'store_epoch')",
  );
  c.close();
  return Object.fromEntries(r.rows.map((x) => [String(x.key), String(x.value)]));
}

describe("70113-2: the open never lowers schema_version, and writes nothing to a database it refuses", () => {
  it("provisioning a local file one additive step ahead keeps its schema_version, and it opens", async () => {
    await copySrcAs("ahead-noepoch");
    await setKey("ahead-noepoch", "schema_version", ahead);
    await setKey("ahead-noepoch", "store_epoch", null);
    await forUserAt(A, "ahead-noepoch").getLastSync();
    const k = await keys("ahead-noepoch");
    console.log(`70113-2a schema_version after the open: ${k.schema_version} (was ${ahead})`);
    expect(k.schema_version).toBe(ahead);
    expect(k.store_epoch).toMatch(/^[a-z0-9]{12}$/);
  });

  it("a rebuild ahead (min_reader above the code) with no epoch is refused before anything is written", async () => {
    await copySrcAs("rebuilt-noepoch");
    await setKey("rebuilt-noepoch", "schema_version", ahead);
    await setKey("rebuilt-noepoch", "min_reader", ahead);
    await setKey("rebuilt-noepoch", "store_epoch", null);
    const before = await dumpDb("rebuilt-noepoch");
    const keysBefore = await keys("rebuilt-noepoch");
    await expect(forUserAt(A, "rebuilt-noepoch").getLastSync()).rejects.toMatchObject({ code: "too-new" });
    const keysAfter = await keys("rebuilt-noepoch");
    console.log(`70113-2b keys before ${JSON.stringify(keysBefore)} after ${JSON.stringify(keysAfter)}`);
    expect(keysAfter).toEqual(keysBefore);
    expect(await dumpDb("rebuilt-noepoch")).toBe(before);
  });

  it("openVerdict refuses too-new ahead of the provision branch, local or remote", () => {
    const rebuilt = { owner_uid: A, schema_version: ahead, min_reader: ahead };
    expect(openVerdict(rebuilt, A, local)).toMatchObject({ kind: "refuse", code: "too-new" });
    expect(openVerdict(rebuilt, A, { local: false, mayApply: true })).toMatchObject({ kind: "refuse", code: "too-new" });
  });
});

describe("70113-2 controls: the fix keeps raising a version behind and provisioning what min_reader admits", () => {
  it("control: a local file behind (schema_version 0, no epoch) is provisioned and raised to the code's version", async () => {
    await copySrcAs("behind-noepoch");
    await setKey("behind-noepoch", "schema_version", "0");
    await setKey("behind-noepoch", "store_epoch", null);
    await forUserAt(A, "behind-noepoch").getLastSync();
    const k = await keys("behind-noepoch");
    console.log(`70113-2 control schema_version after the open: ${k.schema_version} (was 0)`);
    expect(k.schema_version).toBe(String(USER_SCHEMA_VERSION));
    expect(k.store_epoch).toMatch(/^[a-z0-9]{12}$/);
  });

  it("control: min_reader equal to the code's version still provisions a local file", () => {
    const atCode = { owner_uid: A, schema_version: String(USER_SCHEMA_VERSION), min_reader: String(USER_SCHEMA_VERSION) };
    expect(openVerdict(atCode, A, local)).toEqual({ kind: "provision" });
    expect(openVerdict({}, A, local)).toEqual({ kind: "provision" });
  });
});
