// Lane 71604 (adversarial review of port/71600-p2-p3-on-p4a at 6d1923c0), finding 71604-1.
// Ported by lane 71730 from review/71604-port 5d29812a (tests/lane71604-1-invite-reapprove-schema1-db.test.ts),
// unchanged but for this header and the checks after the re-run (the column added, the friend's row and
// schema_version kept), with the fix in scripts/invite.mjs.
//
// scripts/invite.mjs --approve is documented to re-run on an approved request ("on an approved request, a new link")
// and to resume a crashed provisioning, and in both cases it runs every USER_SCHEMA_STATEMENTS line against the
// friend's EXISTING database ("Each step is re-runnable"). The port (lanes 71600, 71601) appended P2's and P3's
// partial indexes to that list. A friend database provisioned before the deploy, by mu/deploy-p4a's
// user-schema.ts (schema 1, a plays table with no listened_ms), keeps its old plays table through
// `CREATE TABLE IF NOT EXISTS`, and the next statement, `CREATE INDEX ... WHERE listened_ms IS NULL`, fails with
// "no such column: listened_ms". An unclaimed invite's database is never opened by the app (no session), so the
// app's own schema step 2 has not added the column. Rem then cannot mint a new join link for that invite.
//
// The scaffold (scripted Turso Platform API, local files) is tests/isolation/invite-user-scripts.test.ts's.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createClient, type Client } from "@libsql/client";
import { randomBytes } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createJoinRequest } from "@/lib/app-db";
import { appTokenStore } from "@/lib/token-store-app";
// @ts-expect-error -- plain-Node scripts with no type declarations
import { main as invite } from "../scripts/invite.mjs";
import { freshAppDb, seedUser } from "./isolation/harness";

const SECRET = "PLATFORM-SECRET-do-not-print";
const ADMIN = "aaaaaaaaaaaa";
let db: ReturnType<typeof freshAppDb>;
let dir: string;
let dbs: Record<string, { Hostname: string; group: string }>;
let logs: string[];
let clock: number;
let tele: Client;
const q = async (sql: string, args: Record<string, string | number | null> = {}) => (await db.raw().execute({ sql, args })).rows;
const fileFor = (host: string) => (host.startsWith("lazyboy-app-") ? db.url : `file:${path.join(dir, `${host}.db`)}`);

function deps() {
  let n = 0;
  return {
    env: { TELEMETRY_DATABASE_URL: `file:${path.join(dir, "telemetry.db")}` },
    platformToken: () => SECRET,
    fetch: async (url: string, init: RequestInit) => {
      const p = url.replace("https://api.turso.tech/v1/organizations/remtbkv", "");
      const body = init.body ? JSON.parse(String(init.body)) : null;
      const one = /^\/databases\/([^/?]+)$/.exec(p);
      if (init.method === "GET" && one) {
        const d = dbs[one[1]];
        return d ? Response.json({ database: { Name: one[1], ...d } }) : Response.json({ error: "not found" }, { status: 404 });
      }
      if (init.method === "POST" && p === "/databases") {
        dbs[body.name] = { Hostname: `${body.name}-remtbkv.example`, group: body.group };
        return Response.json({ database: { Name: body.name, Hostname: dbs[body.name].Hostname } });
      }
      const tok = /^\/databases\/([^/]+)\/auth\/tokens\?expiration=1h&authorization=(full-access|read-only)$/.exec(p);
      if (init.method === "POST" && tok) return Response.json({ jwt: `jwt-${tok[1]}` });
      return Response.json({ error: "unscripted" }, { status: 500 });
    },
    open: (url: string) => createClient({ url: url.startsWith("file:") ? url : fileFor(url.replace("https://", "")), intMode: "number" }),
    log: (s: string) => void logs.push(s),
    now: () => clock,
    randomBytes: (k: number) => {
      n++;
      return Buffer.alloc(k, n * 7 + 1);
    },
    sleep: async (ms: number) => {
      clock += ms;
    },
  };
}

// mu/deploy-p4a f2c8937f src/lib/user-schema.ts: the plays table and the four meta keys as production provisions a
// friend's database today (schema 1, min_reader 1).
const P4A_PLAYS = `CREATE TABLE plays (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    track_id TEXT NOT NULL,
    played_at TEXT NOT NULL,
    context_type TEXT,
    context_uri TEXT,
    ctx_orphan INTEGER,
    skipped INTEGER,
    UNIQUE (track_id, played_at)
  )`;

beforeEach(async () => {
  db = freshAppDb();
  dir = mkdtempSync(path.join(process.env.TMPDIR ?? tmpdir(), "lazyboy-71604-"));
  dbs = { "lazyboy-app": { Hostname: "lazyboy-app-remtbkv.example", group: "default" } };
  logs = [];
  clock = Date.now();
  vi.stubEnv("TOKEN_KEYS", `v1:${randomBytes(32).toString("base64")}`);
  vi.stubEnv("SIGNUPS", "invite");
  vi.spyOn(console, "error").mockImplementation(() => {});
  await appTokenStore().get(ADMIN as never);
  await seedUser(db.raw(), { uid: ADMIN, status: "active", admin: true });
  tele = createClient({ url: `file:${path.join(dir, "telemetry.db")}` });
});
afterEach(() => {
  db.close();
  tele.close();
  rmSync(dir, { recursive: true, force: true });
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("71604-1: invite.mjs --approve on an invite provisioned before the deploy", () => {
  it("mints a new join link for an approved, unclaimed invite whose database is at schema 1", async () => {
    const r = await createJoinRequest({ email: "sam@example.com", name: "Sam", agreed: true, now: clock });
    if (!r.ok) throw new Error(r.reason);
    expect(await invite(["--approve", r.id], deps())).toBe(0);
    const [u] = await q("SELECT uid FROM users WHERE is_admin = 0");
    // Make the friend's database what production's line provisioned before the deploy: the schema-1 plays table,
    // no P2/P3 indexes, schema_version 1.
    const friend = createClient({ url: fileFor(`lb-u-${u.uid}-remtbkv.example`) });
    await friend.executeMultiple(
      `DROP INDEX IF EXISTS idx_plays_listened_null; DROP INDEX IF EXISTS idx_plays_catalog; DROP TABLE plays; ${P4A_PLAYS};
       CREATE INDEX IF NOT EXISTS idx_plays_track ON plays (track_id);
       CREATE INDEX IF NOT EXISTS idx_plays_played_at ON plays (played_at);
       CREATE INDEX IF NOT EXISTS idx_plays_skip_null ON plays (played_at) WHERE skipped IS NULL;
       CREATE INDEX IF NOT EXISTS idx_plays_context ON plays (context_uri);
       CREATE INDEX IF NOT EXISTS idx_plays_orphan_null ON plays (id) WHERE ctx_orphan IS NULL;
       UPDATE meta SET value = '1' WHERE key = 'schema_version';
       INSERT INTO plays (track_id, played_at) VALUES ('t-kept', '2026-10-20T00:00:00Z');`,
    );
    friend.close();
    logs = [];
    // After the deploy, Rem asks for a new link for the same request (the documented re-run).
    let threw: unknown = null;
    let code: unknown = null;
    try {
      code = await invite(["--approve", r.id], deps());
    } catch (e) {
      threw = e;
    }
    expect(String(threw ?? ""), "the re-run must not die on the friend's schema-1 plays table").not.toMatch(/listened_ms/);
    expect(code).toBe(0);
    expect(logs.join("\n")).toMatch(/\/api\/join\/link\?t=/);
    // The column is added in place: the friend's row stays, and schema_version stays 1 so the app's
    // own steps 2 and 3 still run at the first open (step 2 finds the column and adds only its index).
    const after = createClient({ url: fileFor(`lb-u-${u.uid}-remtbkv.example`) });
    expect((await after.execute("PRAGMA table_info(plays)")).rows.map((x) => String(x.name))).toContain("listened_ms");
    expect((await after.execute("SELECT track_id, listened_ms FROM plays")).rows.map((x) => ({ ...x }))).toEqual([{ track_id: "t-kept", listened_ms: null }]);
    expect((await after.execute("SELECT value FROM meta WHERE key = 'schema_version'")).rows[0].value).toBe("1");
    expect((await after.execute("SELECT count(*) AS n FROM sqlite_master WHERE name IN ('idx_plays_listened_null', 'idx_plays_catalog')")).rows[0].n).toBe(2);
    after.close();
  });
});
