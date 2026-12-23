// Lane 70140 (finding 70122-3): with TELEMETRY_DATABASE_URL blank (.env.example's dev setting) or
// unset, np-latency.mjs must read client_metrics from the core store, as db.ts does for the
// telemetry client (`separateTelemetry = !!telemetryUrl && telemetryUrl !== url`), instead of dying
// with libSQL's URL_INVALID. A telemetry URL set to another store is still read there (control).
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createClient } from "@libsql/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { processEnv } from "./child-env";
import { ownerStore, ownerUid } from "./owner-store";

const DB = process.env.TURSO_DATABASE_URL!;
if (!DB.startsWith("file:")) throw new Error(`lane 70140 tests run on a file store only, got ${DB}`);
const root = path.resolve(__dirname, "..");
const scratch = mkdtempSync(path.join(tmpdir(), "lb70140-np-"));
// Remove this file's temp dirs after its tests (finding 71003-1).
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
const TELEMETRY = `file:${path.join(scratch, "telemetry.db")}`;
const NP = path.join(root, "scripts", "np-latency.mjs");
const since = "2026-11-01T00:00:00.000Z";
const args = ["--user", ownerUid(), "--since", since];

function run(extra: Record<string, string> = {}) {
  const r = spawnSync(process.execPath, [NP, ...args], {
    cwd: root,
    encoding: "utf8",
    env: processEnv({ PATH: process.env.PATH!, HOME: scratch, OWNER_UID: ownerUid(), TURSO_DATABASE_URL: DB, ...extra }),
  });
  return { status: r.status, out: `${r.stdout}${r.stderr}` };
}

const TABLE = `CREATE TABLE IF NOT EXISTS client_metrics (id INTEGER PRIMARY KEY AUTOINCREMENT, ts TEXT NOT NULL,
  session TEXT, event TEXT NOT NULL, value REAL, meta TEXT, user_id TEXT);`;
const row = (seq: number) =>
  `INSERT INTO client_metrics (ts, session, event, value, meta, user_id) VALUES
   ('2026-12-01T00:0${seq}:00.000Z', 's1', 'np-change', 730, 'pv:ab12cd34|path=poll|kind=skip|seq=${seq}', '${ownerUid()}');`;

describe("lane 70140: np-latency's telemetry client falls back to the core store", () => {
  // One np-change row in the core store, two in a separate telemetry store.
  beforeAll(async () => {
    await ownerStore().setUserTzOffset(-240); // opens and provisions the core file for the owner
    const core = createClient({ url: DB });
    await core.executeMultiple(TABLE + row(1));
    core.close();
    const tel = createClient({ url: TELEMETRY });
    await tel.executeMultiple(TABLE + row(1) + row(2));
    tel.close();
  });

  it("control: TELEMETRY_DATABASE_URL naming another store reads client_metrics there", () => {
    const r = run({ TELEMETRY_DATABASE_URL: TELEMETRY });
    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain(`np-change since ${since}: 2 rows`);
  });

  it("TELEMETRY_DATABASE_URL blank reads client_metrics from the core store", () => {
    const r = run({ TELEMETRY_DATABASE_URL: "", TELEMETRY_AUTH_TOKEN: "" });
    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain(`np-change since ${since}: 1 rows`);
  });

  it("TELEMETRY_DATABASE_URL unset reads client_metrics from the core store", () => {
    const r = run();
    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain(`np-change since ${since}: 1 rows`);
  });

  it("TELEMETRY_DATABASE_URL equal to the core URL reads the core store", () => {
    const r = run({ TELEMETRY_DATABASE_URL: DB });
    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain(`np-change since ${since}: 1 rows`);
  });
});
