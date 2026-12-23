// Lane 71642, finding 71401-1: backfill-from-backstop.mjs:43 reads `--db` only through
// `dbFlag >= 0`, and every other test puts `--db` last with TURSO_DATABASE_URL also naming the
// store, so `dbFlag > 0` passed them all. This case gives `--db` FIRST and takes
// TURSO_DATABASE_URL out of the child's environment: only the flag can name the store. The
// script runs as a child process on this file's throwaway store (tests/setup.ts) with the
// lane 8095 helpers' environment otherwise.
import { spawnSync } from "node:child_process";
import path from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { ownerStore, ownerUid } from "./owner-store";
import { DB, captured, childEnv, play, q, writeDump } from "./lane8112-helpers";

const owner = ownerStore();
const root = path.resolve(__dirname, "..");

describe("backfill-from-backstop with --db first (lane 71642, finding 71401-1)", () => {
  // The store's schema is created by the app's first write; the scripts never create it.
  beforeAll(async () => {
    await owner.recordPlays([play("seed", "2026-08-01T09:00:00.000Z")]);
  });

  it("reads the store from a leading --db when TURSO_DATABASE_URL is unset", async () => {
    const dump = writeDump("b71642-first.jsonl", [captured("dbfirst", "2026-08-02T10:00:00.000Z")]);
    const env: Record<string, string> = childEnv();
    delete env.TURSO_DATABASE_URL;
    const r = spawnSync(
      process.execPath,
      [path.join(root, "scripts", "backfill-from-backstop.mjs"), "--db", DB, dump, "--user", ownerUid()],
      { cwd: root, encoding: "utf8", env: env as NodeJS.ProcessEnv },
    );
    const out = `${r.stdout}${r.stderr}`;
    expect(r.status, out).toBe(0);
    expect(out).toContain("1 captured, 1 inserted");
    expect(await q("SELECT played_at FROM plays WHERE track_id = 'dbfirst'")).toEqual([
      { played_at: "2026-08-02T10:00:00.000Z" },
    ]);
  }, 60_000);
});
