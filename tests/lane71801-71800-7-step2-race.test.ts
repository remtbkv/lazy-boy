// Lane 71801, audit 71800 finding 7: user schema step 2 (db.ts migrateListenedMs) reads
// `PRAGMA table_info(plays)` and then sends `ALTER TABLE plays ADD COLUMN listened_ms`, two round trips.
// Two cold instances opening the same database at deploy (the cron tick and a page load) can both read
// no column; the second ALTER fails with "duplicate column name" and that open errors. Here the other
// instance's ALTER lands right after this one's PRAGMA read (a second client on the same file). The
// open must still finish at the code's schema with the column and the index.
import path from "node:path";
import type { Client, InStatement } from "@libsql/client";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { forUserAt, USER_SCHEMA_VERSION } from "@/lib/db";
import { A, useUserFiles } from "./isolation/user-dbs";

const race = { armed: "" };

vi.mock("@libsql/client", async (importOriginal) => {
  const m = await importOriginal<typeof import("@libsql/client")>();
  return {
    ...m,
    createClient: (cfg: Parameters<typeof m.createClient>[0]) => {
      const c = m.createClient(cfg);
      const execute = c.execute.bind(c) as (s: InStatement) => ReturnType<Client["execute"]>;
      (c as { execute: unknown }).execute = async (s: InStatement) => {
        const r = await execute(s);
        const sql = typeof s === "string" ? s : s.sql;
        if (race.armed && cfg.url === race.armed && sql === "PRAGMA table_info(plays)") {
          race.armed = "";
          const other = m.createClient({ url: cfg.url });
          try {
            await other.execute("ALTER TABLE plays ADD COLUMN listened_ms INTEGER");
          } finally {
            other.close();
          }
        }
        return r;
      };
      return c;
    },
  };
});

let dir = "";
beforeAll(() => {
  dir = useUserFiles();
});

async function onFile<T>(db: string, fn: (c: Client) => Promise<T>): Promise<T> {
  const { createClient } = await vi.importActual<typeof import("@libsql/client")>("@libsql/client");
  const c = createClient({ url: `file:${path.join(dir, `${db}.db`)}`, intMode: "number" });
  try {
    return await fn(c);
  } finally {
    c.close();
  }
}

describe("71800-7: two instances racing schema step 2", () => {
  it("an open whose ALTER loses the race to another instance's still finishes the step", async () => {
    // A database at schema 1: provisioned, then the column and its index taken back out.
    await forUserAt(A, "seed").getLastSync();
    await onFile("seed", async (c) => {
      await c.execute("DROP INDEX IF EXISTS idx_plays_listened_null");
      await c.execute("ALTER TABLE plays DROP COLUMN listened_ms");
      await c.execute("INSERT OR REPLACE INTO meta (key, value) VALUES ('schema_version', '1')");
    });
    // A second name for the file, never opened in this process (a cold instance).
    await onFile("seed", (c) => c.execute(`VACUUM INTO '${path.join(dir, "cold.db")}'`));
    race.armed = `file:${path.join(dir, "cold.db")}`;
    await expect(forUserAt(A, "cold").getLastSync()).resolves.not.toThrow();
    expect(race.armed).toBe(""); // the race was run
    const cols = await onFile("cold", async (c) => (await c.execute("PRAGMA table_info(plays)")).rows.map((r) => String(r.name)));
    expect(cols.filter((n) => n === "listened_ms")).toHaveLength(1);
    const ix = await onFile("cold", async (c) =>
      (await c.execute("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_plays_listened_null'")).rows.length,
    );
    expect(ix).toBe(1);
    const v = await onFile("cold", async (c) => (await c.execute("SELECT value FROM meta WHERE key = 'schema_version'")).rows[0].value);
    expect(String(v)).toBe(String(USER_SCHEMA_VERSION));
  }, 60_000);
});
