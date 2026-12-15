// Lane 70913 (finding 70857-1, ported from lane 70857's repro): np-latency.mjs took the word after
// `--since` with no check, so `--since` as the last argument crashed with a libSQL TypeError at the
// client_metrics query, and a value Date.parse cannot read crashed with a RangeError at the plays
// query. Either must stop with a usage line on stderr and exit 2, as scriptUserOrExit does for a
// bad --user. Runs over a throwaway local SQLite file holding the two tables the script reads.
import { spawnSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createClient } from "@libsql/client";
import { beforeAll, describe, expect, it } from "vitest";

const root = path.resolve(__dirname, "..");
const scratch = mkdtempSync(path.join(tmpdir(), "lb70913-np-"));
const DB = `file:${path.join(scratch, "store.db")}`;
const NP = path.join(root, "scripts", "np-latency.mjs");
const UID = "aaaaaaaaaaaa";

// A clean environment: no TURSO_AUTH_TOKEN, no TELEMETRY_*, no .env.local; only the file store.
function run(args: string[]) {
  const r = spawnSync(process.execPath, [NP, ...args], {
    cwd: root,
    encoding: "utf8",
    env: { PATH: process.env.PATH!, HOME: scratch, OWNER_UID: UID, TURSO_DATABASE_URL: DB },
  });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr, out: `${r.stdout}${r.stderr}` };
}

describe("lane 70913: np-latency's --since needs a date", () => {
  beforeAll(async () => {
    const c = createClient({ url: DB });
    await c.batch(
      [
        "CREATE TABLE client_metrics (ts TEXT, session TEXT, event TEXT, value REAL, meta TEXT, user_id TEXT)",
        "CREATE TABLE plays (id INTEGER PRIMARY KEY, track_id TEXT, played_at TEXT, skipped INTEGER)",
      ],
      "write",
    );
    c.close();
  });

  it("control: an ISO date runs to the end over the empty store", () => {
    const r = run(["--user", UID, "--since", "2026-12-01T00:00:00.000Z"]);
    expect(r.status, r.out).toBe(0);
    expect(r.stdout).toContain("np-change since 2026-12-01T00:00:00.000Z: 0 rows");
  });

  it("--since as the last argument exits 2 with the usage line", () => {
    const r = run(["--user", UID, "--since"]);
    expect(r.status, r.out).toBe(2);
    expect(r.stderr).toMatch(/^--since <ISO date>/);
    expect(r.stderr).not.toMatch(/Error/);
  });

  it("a value Date.parse cannot read exits 2 with the usage line", () => {
    const r = run(["--user", UID, "--since", "last-tuesday"]);
    expect(r.status, r.out).toBe(2);
    expect(r.stderr).toMatch(/^--since <ISO date>/);
    expect(r.stderr).not.toMatch(/Error/);
  });

  it("--since followed by another flag exits 2 with the usage line", () => {
    const r = run(["--since", "--user", UID]);
    expect(r.status, r.out).toBe(2);
    expect(r.stderr).toMatch(/^--since <ISO date>/);
  });
});
