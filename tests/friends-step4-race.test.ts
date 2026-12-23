// feat/friends review: user schema step 4 (db.ts migratePlaylistPublic) has step 2's shape, a
// PRAGMA read then an ALTER, so two cold instances opening at deploy can both read no is_public;
// the second ALTER fails with "duplicate column name". Same harness as lane71801's step 2 test.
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
        if (race.armed && cfg.url === race.armed && sql === "PRAGMA table_info(playlists)") {
          race.armed = "";
          const other = m.createClient({ url: cfg.url });
          try {
            await other.execute("ALTER TABLE playlists ADD COLUMN is_public INTEGER");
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

describe("two instances racing schema step 4", () => {
  it("an open whose ALTER loses the race to another instance's still finishes the step", async () => {
    // A database at schema 3: provisioned, then is_public taken back out.
    await forUserAt(A, "seed").getLastSync();
    await onFile("seed", async (c) => {
      await c.execute("ALTER TABLE playlists DROP COLUMN is_public");
      await c.execute("INSERT OR REPLACE INTO meta (key, value) VALUES ('schema_version', '3')");
    });
    await onFile("seed", (c) => c.execute(`VACUUM INTO '${path.join(dir, "cold.db")}'`));
    race.armed = `file:${path.join(dir, "cold.db")}`;
    await expect(forUserAt(A, "cold").getLastSync()).resolves.not.toThrow();
    expect(race.armed).toBe("");
    const cols = await onFile("cold", async (c) => (await c.execute("PRAGMA table_info(playlists)")).rows.map((r) => String(r.name)));
    expect(cols.filter((n) => n === "is_public")).toHaveLength(1);
    const v = await onFile("cold", async (c) => (await c.execute("SELECT value FROM meta WHERE key = 'schema_version'")).rows[0].value);
    expect(String(v)).toBe(String(USER_SCHEMA_VERSION));
  }, 60_000);
});
