// Lane 70913 (finding 70857-1, ported from lane 70857's repro): np-latency.mjs took the word after
// `--since` with no check, so `--since` as the last argument crashed with a libSQL TypeError at the
// client_metrics query, and a value Date.parse cannot read crashed with a RangeError at the plays
// query. Either must stop with a usage line on stderr and exit 2, as scriptUserOrExit does for a
// bad --user. Runs over a throwaway local SQLite file holding the two tables the script reads.
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createClient } from "@libsql/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { processEnv } from "./child-env";

const root = path.resolve(__dirname, "..");
const scratch = mkdtempSync(path.join(tmpdir(), "lb70913-np-"));
// Remove this file's temp dirs after its tests (finding 71003-1).
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
const DB = `file:${path.join(scratch, "store.db")}`;
const NP = path.join(root, "scripts", "np-latency.mjs");
const UID = "aaaaaaaaaaaa";

// A clean environment: no TURSO_AUTH_TOKEN, no TELEMETRY_*, no .env.local; only the file store.
function run(args: string[], db = DB, extra: Record<string, string> = {}) {
  const r = spawnSync(process.execPath, [NP, ...args], {
    cwd: root,
    encoding: "utf8",
    env: processEnv({ PATH: process.env.PATH!, HOME: scratch, OWNER_UID: UID, TURSO_DATABASE_URL: db, ...extra }),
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

// Lane 70925 (finding 70920-1): the check admits any value Date.parse can read, but the
// client_metrics query compared the raw string as text against ts (toISOString form, db.ts's
// recordClientMetrics), so "Dec 1 2026" counted 0 rows and "12/01/2026" counted every row. A
// non-ISO value must count what the ISO form of the same instant counts.
describe("lane 70925: a non-ISO --since counts what its ISO instant counts", () => {
  const NY = { TZ: "America/New_York" };
  const ISO = "2026-12-01T05:00:00.000Z"; // midnight Dec 1 2026 in New York
  const store = async (name: string, stamps: string[]) => {
    const db = `file:${path.join(scratch, name)}`;
    const c = createClient({ url: db });
    await c.batch(
      [
        "CREATE TABLE client_metrics (ts TEXT, session TEXT, event TEXT, value REAL, meta TEXT, user_id TEXT)",
        "CREATE TABLE plays (id INTEGER PRIMARY KEY, track_id TEXT, played_at TEXT, skipped INTEGER)",
        ...stamps.map((ts, i) => ({
          sql: "INSERT INTO client_metrics VALUES (?, 's', 'np-change', 100, ?, ?)",
          args: [ts, `path=poll|kind=track|seq=${i + 1}`, UID],
        })),
      ],
      "write",
    );
    c.close();
    return db;
  };
  const count = (r: ReturnType<typeof run>) => {
    expect(r.status, r.out).toBe(0);
    return r.stdout.match(/^np-change since .*: (\d+) rows$/m)?.[1];
  };

  it("one row before and one after the date: each form counts 1", async () => {
    const db = await store("nonIso.db", ["2026-11-20T12:00:00.000Z", "2026-12-05T12:00:00.000Z"]);
    expect(count(run(["--user", UID, "--since", ISO], db, NY))).toBe("1");
    for (const since of ["Dec 1 2026", "12/01/2026"]) {
      expect(count(run(["--user", UID, "--since", since], db, NY)), since).toBe("1");
    }
  });

  it("a row stored at the boundary instant is counted by every form", async () => {
    const db = await store("boundary.db", ["2026-11-20T12:00:00.000Z", ISO, "2026-12-05T12:00:00.000Z"]);
    expect(count(run(["--user", UID, "--since", ISO], db, NY))).toBe("2");
    for (const since of ["Dec 1 2026", "12/01/2026", "2026-12-01T05:00:00Z"]) {
      expect(count(run(["--user", UID, "--since", since], db, NY)), since).toBe("2");
    }
  });
});
