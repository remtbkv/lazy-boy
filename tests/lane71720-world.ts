// Lane 71720's simulated world for the deletion findings of lane 71712: the real app database and
// telemetry store over local files (tests/isolation/harness.ts), and Turso's Platform API as a map
// of local database files, as tests/isolation/t11-deletion.test.ts builds it. "Destroyed" means the
// file and its entry are gone.
import { mkdtempSync, rmSync } from "node:fs";
import path from "node:path";
import { createClient } from "@libsql/client";
import { execDeletionStatements, getAppMeta } from "@/lib/app-db";
import type { DeletionDeps } from "@/lib/deletion";
import { appendLifecycle, deleteUserTelemetry } from "@/lib/telemetry-lifecycle";
import { freshAppDb } from "./isolation/harness";

export type World = {
  db: ReturnType<typeof freshAppDb>;
  files: Map<string, string>;
  destroyed: string[];
  clock: { now: number };
  q: (sql: string, args?: Record<string, string | number | null>) => Promise<Record<string, unknown>[]>;
  userFile: (name: string, owner: string | null) => Promise<void>;
  deps: (over?: Partial<DeletionDeps>) => DeletionDeps;
  close: () => void;
};

export async function world(t0: number): Promise<World> {
  const db = freshAppDb();
  await getAppMeta("schema_version");
  const dir = mkdtempSync(path.join(process.env.TMPDIR ?? "/tmp", "lane71720-"));
  const files = new Map<string, string>();
  const destroyed: string[] = [];
  const clock = { now: t0 };
  const q = async (sql: string, args: Record<string, string | number | null> = {}) =>
    (await db.raw().execute({ sql, args })).rows as unknown as Record<string, unknown>[];
  async function userFile(name: string, owner: string | null): Promise<void> {
    const file = path.join(dir, `${name}.db`);
    rmSync(file, { force: true });
    const c = createClient({ url: `file:${file}` });
    await c.execute("CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT)");
    if (owner !== null) await c.execute({ sql: "INSERT INTO meta VALUES ('owner_uid', ?)", args: [owner] });
    c.close();
    files.set(name, file);
  }
  const deps = (over: Partial<DeletionDeps> = {}): DeletionDeps => ({
    exec: execDeletionStatements,
    databases: async () => [...files.keys()],
    async ownerOf(name) {
      const file = files.get(name);
      if (!file) return null;
      const c = createClient({ url: `file:${file}` });
      const r = await c.execute("SELECT value FROM meta WHERE key = 'owner_uid'");
      c.close();
      return r.rows[0] ? String(r.rows[0].value) : "";
    },
    async destroy(name) {
      const file = files.get(name);
      if (file) rmSync(file);
      files.delete(name);
      destroyed.push(name);
    },
    telemetry: { deleteUser: deleteUserTelemetry, appendLifecycle },
    now: () => clock.now,
    by: "test",
    ...over,
  });
  return {
    db,
    files,
    destroyed,
    clock,
    q,
    userFile,
    deps,
    close: () => {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
