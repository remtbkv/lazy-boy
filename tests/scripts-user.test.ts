// T10 (PLAN.md §6.4): every script that reads or writes a user's database requires --user, checks
// it before it opens anything, and refuses a database that names another owner; the backstop
// replay runs for the admin alone. The scripts run as real child processes against throwaway
// files; a refusal must leave no file behind (it never opened one).
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createClient } from "@libsql/client";
import { afterAll, describe, expect, it } from "vitest";
import { processEnv } from "./child-env";
import { scriptUser, ScriptUserError, withoutUser } from "../scripts/script-user.mjs";

const root = path.resolve(__dirname, "..");
const OWNER = "ownerownerow";
const OTHER = "bbbbbbbbbbbb";

// Each store script, with the arguments it needs to get as far as opening its database.
const SCRIPTS: Record<string, string[]> = {
  "backfill-from-backstop.mjs": ["/nonexistent/backstop.jsonl"],
  "import-extended-history.mjs": ["/nonexistent/export"],
  "backfill-scan.mjs": [],
  "bench-reads.mjs": ["cold"],
  "migrate-skip-rule.mjs": [],
  "verify-derived.mjs": [],
};

function run(script: string, args: string[], dbUrl: string) {
  return spawnSync(process.execPath, [path.join(root, "scripts", script), ...args], {
    cwd: root,
    encoding: "utf8",
    env: { ...process.env, OWNER_UID: OWNER, TURSO_DATABASE_URL: dbUrl, TURSO_AUTH_TOKEN: "" },
  });
}

// Remove this file's temp dirs after its tests (finding 71003-1).
const made: string[] = [];
afterAll(() => {
  for (const d of made) rmSync(d, { recursive: true, force: true });
});

function freshPath(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "lazyboy-t10-"));
  made.push(dir);
  return path.join(dir, "never.db");
}

describe("T10: the scripts' --user", () => {
  for (const [script, args] of Object.entries(SCRIPTS)) {
    const dbArgs = (file: string) =>
      script === "backfill-from-backstop.mjs" || script === "import-extended-history.mjs" ? ["--db", `file:${file}`] : [];

    it(`${script} exits 2 without --user, before opening a database`, () => {
      const file = freshPath();
      const r = run(script, [...args, ...dbArgs(file)], `file:${file}`);
      expect(r.status, r.stderr).toBe(2);
      expect(r.stderr).toMatch(/--user <uid> is required/);
      expect(existsSync(file)).toBe(false);
    });

    it(`${script} exits 2 for a user it does not know`, () => {
      const file = freshPath();
      const r = run(script, [...args, "--user", OTHER, ...dbArgs(file)], `file:${file}`);
      expect(r.status, r.stderr).toBe(2);
      // The admin-only replay refuses anyone else before it reads the app database (lane 71764).
      expect(r.stderr).toMatch(
        new RegExp(script === "backfill-from-backstop.mjs" ? `${OTHER} is not the admin` : `no user ${OTHER}`),
      );
      expect(existsSync(file)).toBe(false);
    });
  }

  it("a database that names another owner is refused after --user passes", async () => {
    const file = freshPath();
    const c = createClient({ url: `file:${file}` });
    await c.executeMultiple(
      `CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT); INSERT INTO meta VALUES ('owner_uid', '${OTHER}');`,
    );
    c.close();
    const r = run("verify-derived.mjs", ["--user", OWNER], `file:${file}`);
    expect(r.status, r.stderr).toBe(2);
    expect(r.stderr).toMatch(new RegExp(`belongs to ${OTHER}, not ${OWNER}`));
  });
});

describe("scriptUser", () => {
  // A store file in a fresh directory, so the app database the lookup reads (app.db beside it,
  // lane 71764) does not exist.
  const env = processEnv({ OWNER_UID: OWNER, TURSO_DATABASE_URL: `file:${freshPath()}` });

  it("returns the owner, the admin, at Rem's database", async () => {
    expect(await scriptUser(["x", "--user", OWNER], env)).toEqual({ uid: OWNER, admin: true, dbName: "lazyboy" });
    expect((await scriptUser(["--user", OWNER], env, { adminOnly: true })).admin).toBe(true);
  });

  it("refuses a missing, malformed or unknown --user, and any user when OWNER_UID is unset", async () => {
    await expect(scriptUser(["x"], env)).rejects.toThrow(ScriptUserError);
    await expect(scriptUser(["--user"], env)).rejects.toThrow(/required/);
    await expect(scriptUser(["--user", "Rem"], env)).rejects.toThrow(/required/);
    await expect(scriptUser(["--user", OTHER], env)).rejects.toThrow(/no user/);
    await expect(scriptUser(["--user", OWNER], processEnv({}))).rejects.toThrow(/OWNER_UID/);
  });

  it("withoutUser drops the flag and its value, leaving the rest in order", () => {
    expect(withoutUser(["a", "--user", OWNER, "--db", "f"])).toEqual(["a", "--db", "f"]);
    expect(withoutUser(["a"])).toEqual(["a"]);
  });
});
