// Lane 72730, review of 72716 nit 3: two cold instances open the app database at deploy, both read
// schema 6, and both send step 7's ALTER (friend_reads.stale_at). The second fails with "duplicate
// column name" and its batch rolls back; the open must still finish, since the other instance applied
// the step. A duplicate column with no step applied by anyone (a hand-made column) still refuses.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createClient, type Client } from "@libsql/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ensureAppSchema } from "@/lib/app-db";
import { APP_SCHEMA_VERSION, appSchemaBatches } from "@/lib/app-schema";

let dir = "";
let url = "";
const open = () => createClient({ url, intMode: "number" });
beforeEach(async () => {
  dir = mkdtempSync(path.join(tmpdir(), "lane72730-app-schema-"));
  url = `file:${path.join(dir, "app.db")}`;
  const c = open();
  try {
    for (const batch of appSchemaBatches(0, 0).slice(0, 6)) await c.batch(batch, "write");
  } finally {
    c.close();
  }
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** A client whose first batch runs only after `first` has run on another connection. */
function racing(first: (other: Client) => Promise<void>): { client: Client; raced: () => boolean } {
  const c = open();
  let ran = false;
  const batch = c.batch.bind(c);
  (c as { batch: unknown }).batch = async (...a: Parameters<Client["batch"]>) => {
    if (!ran) {
      ran = true;
      const other = open();
      try {
        await first(other);
      } finally {
        other.close();
      }
    }
    return batch(...a);
  };
  return { client: c, raced: () => ran };
}

const version = async (c: Client) => Number((await c.execute("SELECT value FROM app_meta WHERE key = 'schema_version'")).rows[0].value);
const columns = async (c: Client, table: string) => (await c.execute(`PRAGMA table_info(${table})`)).rows.map((r) => String(r.name));

describe("an app schema step another instance applied first", () => {
  it("the open whose ALTER loses the race still finishes at the code's version", async () => {
    const { client, raced } = racing(async (other) => {
      for (const batch of appSchemaBatches(6, 1)) await other.batch(batch, "write");
    });
    try {
      await expect(ensureAppSchema(client, true)).resolves.toBeUndefined();
      expect(raced()).toBe(true);
      expect(await version(client)).toBe(APP_SCHEMA_VERSION);
      expect((await columns(client, "friend_reads")).filter((n) => n === "stale_at")).toHaveLength(1);
    } finally {
      client.close();
    }
  });

  it("a duplicate column no step accounts for still refuses", async () => {
    const { client } = racing(async (other) => {
      await other.execute("ALTER TABLE friend_reads ADD COLUMN stale_at INTEGER");
    });
    try {
      await expect(ensureAppSchema(client, true)).rejects.toThrow(/duplicate column/i);
      expect(await version(client)).toBe(6);
    } finally {
      client.close();
    }
  });
});
