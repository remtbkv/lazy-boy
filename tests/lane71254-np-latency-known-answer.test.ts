// Lane 71254: np-latency.mjs's printed report on a hand-made store built from db.ts's own schema
// (CORE_SCHEMA + TELEMETRY_SCHEMA + the columns its migrations add). The header promises
// "client_metrics, this user's rows only", "n, p50, p95 and max of the bound by path and kind",
// the verdicts joined to the store's plays with a predecessor check, and (:165) that a handoff
// newer than 30 minutes is not judged yet. Every expected line below is worked out by hand.
// Landed by lane 71283 for finding 71254-1 (np-latency's printed report was in no test).
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createClient } from "@libsql/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { processEnv } from "./child-env";

const root = path.resolve(__dirname, "..");
const scratch = mkdtempSync(path.join(tmpdir(), "lb71254-np-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
const NP = path.join(root, "scripts", "np-latency.mjs");
const U = "aaaaaaaaaaaa";
const V = "bbbbbbbbbbbb";

function schema(): string {
  const src = readFileSync(path.join(root, "src/lib/db.ts"), "utf8");
  const core = src.match(/const CORE_SCHEMA = `([\s\S]*?)`;/)![1];
  const tel = src.match(/const TELEMETRY_SCHEMA = `([\s\S]*?)`;/)![1];
  return `${core}\n${tel}
    ALTER TABLE contexts ADD COLUMN checked_at TEXT;
    ALTER TABLE plays ADD COLUMN ctx_orphan INTEGER;
    ALTER TABLE plays ADD COLUMN skipped INTEGER;
    ALTER TABLE client_metrics ADD COLUMN user_id TEXT;`;
}

const iso = (ms: number) => new Date(ms).toISOString();
// A whole second two days back, so every row is well inside the window and the 30-minute settle.
const S = Math.floor((Date.now() - 2 * 86_400_000) / 1000) * 1000;
const SINCE = iso(S);
const MIN = 60_000;

async function plant(file: string, owner: string, rows: { metrics: boolean; plays: boolean }) {
  const c = createClient({ url: `file:${file}` });
  await c.executeMultiple(schema());
  await c.execute({ sql: "INSERT INTO meta (key, value) VALUES ('owner_uid', ?)", args: [owner] });
  if (rows.metrics) {
    const np = (ts: number, session: string, value: number, meta: string, uid = U) => ({
      sql: "INSERT INTO client_metrics (ts, session, event, value, meta, user_id) VALUES (?, ?, 'np-change', ?, ?, ?)",
      args: [iso(ts), session, value, `pv:ab12cd34|${meta}`, uid],
    });
    const ho = (at: number, verdict: string, id: string, pred: string, uid = U) => ({
      sql: "INSERT INTO client_metrics (ts, session, event, value, meta, user_id) VALUES (?, 's1', 'handoff', NULL, ?, ?)",
      args: [iso(at), `pv:ab12cd34|${verdict}|id=${id}|run=23.4s|at=${at}|pred=${pred}|gap=1s|prog=99%|end=?|X — Y|from=`, uid],
    });
    const seqs = [1, 2, 3, 5, 6, 7, 8, 9, 10, 11]; // seq 4 lost
    await c.batch(
      [
        ...seqs.map((seq, i) => np(S + MIN + i * 1000, "s1", 100 * (i + 1), `path=poll|kind=skip|seq=${seq}`)),
        np(S + 5 * MIN, "s2", 650, "path=in-app|kind=in-app|seq=1"),
        np(S + 5 * MIN + 1000, "s2", 700, "path=in-app|kind=in-app|seq=2"),
        np(S + 2 * MIN, "s9", 99_999, "path=poll|kind=skip|seq=7", V), // another user's row
        np(S - 60 * MIN, "s1", 55_555, "path=poll|kind=natural|seq=1"), // before --since
        ho(S + 10 * MIN, "commit", "songA", "prevZ"), // agree; its predecessor played before --since
        ho(S + 20 * MIN, "skip", "songB", "songA"), // agree
        ho(S + 30 * MIN, "commit", "songD", "songB"), // disagree: the store skipped it
        ho(Date.now() - 5 * MIN, "commit", "songC", "songD"), // not settled: not judged
        ho(S + 10 * MIN, "commit", "songA", "prevZ", V), // another user's verdict
      ],
      "write",
    );
  }
  if (rows.plays) {
    const p = (at: number, id: string, skipped: number) => ({
      sql: "INSERT INTO plays (track_id, played_at, skipped) VALUES (?, ?, ?)",
      args: [id, iso(at), skipped],
    });
    await c.batch(
      [
        p(S - 5 * MIN, "prevZ", 0),
        p(S + 10 * MIN + 2000, "songA", 0),
        p(S + 20 * MIN - 3000, "songB", 1),
        p(S + 30 * MIN, "songD", 1),
      ],
      "write",
    );
  }
  c.close();
}

function run(args: string[], env: Record<string, string>) {
  const r = spawnSync(process.execPath, [NP, ...args], {
    cwd: root,
    encoding: "utf8",
    env: processEnv({ PATH: process.env.PATH!, HOME: scratch, OWNER_UID: U, ...env }),
  });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr, out: `${r.stdout}${r.stderr}` };
}

const CORE = path.join(scratch, "core.db");
const TEL = path.join(scratch, "telemetry.db");
const FOREIGN = path.join(scratch, "foreign-core.db");

describe("lane 71254: np-latency's report on a hand-made store", { shuffle: false }, () => {
  beforeAll(async () => {
    await plant(CORE, U, { metrics: true, plays: true });
    await plant(TEL, U, { metrics: true, plays: false });
    await plant(FOREIGN, V, { metrics: false, plays: true });
    // 71318-1, lane 71348: three stores planted; 37-200 ms alone at load 137-139, timed out at the 10 s hook default in a full run (61c8d440).
  }, 60_000);

  const EXPECTED = [
    `np-change since ${SINCE}: 12 rows`,
    "  in-app  in-app   n=   2  p50 650 ms  p95 700 ms  max 700 ms",
    "  poll    skip     n=  10  p50 500 ms  p95 1000 ms  max 1000 ms",
    "  sequence: 2 tab sessions, 1 beacons missing",
    "verdicts: 3 judged, 2 agree, 1 disagree, pending → listen 0 / skip 0, 0 excluded, 0 never listed",
    "  disagree songD: Home commit, store skip",
    "",
  ].join("\n");

  it("one store: this user's rows only, percentiles by path and kind, the verdicts", () => {
    const r = run(["--user", U, "--since", SINCE], { TURSO_DATABASE_URL: `file:${CORE}` });
    expect(r.status, r.out).toBe(0);
    expect(r.stdout).toBe(EXPECTED);
  });

  it("a separate telemetry store gives the same report (np-change and handoff there, plays in core)", () => {
    const r = run(["--user", U, "--since", SINCE], {
      TURSO_DATABASE_URL: `file:${CORE}`,
      TELEMETRY_DATABASE_URL: `file:${TEL}`,
    });
    expect(r.status, r.out).toBe(0);
    expect(r.stdout).toBe(EXPECTED);
  });

  it("the core store naming another owner exits 2, even with a separate telemetry store", () => {
    const r = run(["--user", U, "--since", SINCE], {
      TURSO_DATABASE_URL: `file:${FOREIGN}`,
      TELEMETRY_DATABASE_URL: `file:${TEL}`,
    });
    expect(r.status, r.out).toBe(2);
    expect(r.stderr).toContain(`this database belongs to ${V}, not ${U}`);
    expect(r.stdout).toBe("");
  });

  it("no --user, or a user Phase 1 does not know, exits 2 before any read", () => {
    const none = run(["--since", SINCE], { TURSO_DATABASE_URL: `file:${CORE}` });
    expect(none.status, none.out).toBe(2);
    expect(none.stderr).toMatch(/^--user <uid> is required/);
    const other = run(["--user", V, "--since", SINCE], { TURSO_DATABASE_URL: `file:${CORE}` });
    expect(other.status, other.out).toBe(2);
    expect(other.stderr).toContain(`no user ${V}`);
  });
});
