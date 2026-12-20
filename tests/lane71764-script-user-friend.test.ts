// Lane 71764, finding 71740 A8: no store script accepted a friend. scripts/script-user.mjs refused
// every uid but OWNER_UID and named the admin's database, `lazyboy`, so the import, migrate and
// verify scripts could not run for anyone else. Now a uid other than the admin's is looked up in
// the app database's `users` row (the row forUser's identity read takes db_name from), refused
// when unknown, provisioning, deleting or deleted, and resolved to that row's database.
//
// A fake app database with two friends (A, B) and the refused statuses, each friend with their own
// store file, and Rem's store; all local files under a scratch directory: the local mode
// script-user.mjs takes whenever TURSO_DATABASE_URL is a file: URL, so nothing here reaches the
// Keychain or Turso. The platform mode (Rem's terminal) runs in-process against a scripted Turso
// Platform API, as tests/isolation/invite-user-scripts.test.ts does.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createClient } from "@libsql/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { appSchemaBatches } from "@/lib/app-schema";
import * as su from "../scripts/script-user.mjs";
import { processEnv } from "./child-env";

const root = path.resolve(__dirname, "..");
const scratch = mkdtempSync(path.join(tmpdir(), "lb71764-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const OWNER = "ownerownerow";
const A = "aaaaaaaaaaaa";
const B = "bbbbbbbbbbbb";
const RECONNECT = "cccccccccccc";
const DELETING = "dddddddddddd";
const DELETED = "eeeeeeeeeeee";
const PROVISIONING = "ffffffffffff";
const UNKNOWN = "gggggggggggg";

const REM_URL = `file:${path.join(scratch, "rem.db")}`;
const APP_URL = `file:${path.join(scratch, "app.db")}`; // beside rem.db: the local rule
const TEMPLATE = `file:${path.join(scratch, "{db}.db")}`;
const storeUrl = (uid: string) => TEMPLATE.replace("{db}", `lb-u-${uid}`);
const ENV = processEnv({ OWNER_UID: OWNER, TURSO_DATABASE_URL: REM_URL, STORE_URL_TEMPLATE: TEMPLATE });

// Each user's own plays: A has three, B two, Rem one, so a count says whose store a script read.
const PLAYS: Record<string, string[]> = {
  [A]: ["2026-11-01T10:00:00.000Z", "2026-11-01T10:04:00.000Z", "2026-11-01T10:08:00.000Z"],
  [B]: ["2026-11-02T10:00:00.000Z", "2026-11-02T10:04:00.000Z"],
  [OWNER]: ["2026-11-03T10:00:00.000Z"],
};

/** A store as tests/lane71481-fill-listened-ms.test.ts builds one: db.ts's CORE_SCHEMA plus the
 *  pre-P2 columns, one track, the user's plays, meta.owner_uid. */
async function makeStore(url: string, owner: string): Promise<void> {
  const core = readFileSync(path.join(root, "src/lib/db.ts"), "utf8").match(/const CORE_SCHEMA = `([\s\S]*?)`;/)![1];
  const c = createClient({ url });
  await c.executeMultiple(`${core}
    ALTER TABLE contexts ADD COLUMN checked_at TEXT;
    ALTER TABLE plays ADD COLUMN ctx_orphan INTEGER;
    ALTER TABLE plays ADD COLUMN skipped INTEGER;`);
  await c.batch(
    [
      {
        sql: "INSERT INTO tracks (id, name, artist, uri, album, album_image, duration_ms) VALUES (?, ?, ?, ?, ?, ?, ?)",
        args: ["t1", "The Song", "Artist", "spotify:track:t1", "Album", null, 200000],
      },
      ...(PLAYS[owner] ?? []).map((at) => ({
        sql: "INSERT INTO plays (track_id, played_at, context_type, ctx_orphan, skipped) VALUES ('t1', ?, NULL, 0, 0)",
        args: [at],
      })),
      { sql: "INSERT INTO meta (key, value) VALUES ('owner_uid', ?)", args: [owner] },
    ],
    "write",
  );
  c.close();
}

async function makeAppDb(url: string, rows: { uid: string; status: string; db: string; admin?: boolean }[]) {
  const c = createClient({ url });
  for (const batch of appSchemaBatches(0, 0)) await c.batch(batch, "write");
  for (const r of rows) {
    await c.execute({
      sql: `INSERT INTO users (uid, account_id, spotify_id, db_name, status, status_at, is_admin, session_epoch, invited_at)
            VALUES (?, ?, ?, ?, ?, 0, ?, 0, 0)`,
      args: [r.uid, `acct-${r.uid}`, `sp-${r.uid}`, r.db, r.status, r.admin ? 1 : 0],
    });
  }
  c.close();
}

async function q(url: string, sql: string) {
  const c = createClient({ url, intMode: "number" });
  const res = await c.execute(sql);
  c.close();
  return res.rows.map((r) => ({ ...r })) as Record<string, unknown>[];
}

function run(script: string, args: string[], env: Record<string, string> = {}) {
  const r = spawnSync(process.execPath, [path.join(root, "scripts", script), ...args], {
    cwd: root,
    encoding: "utf8",
    env: { PATH: process.env.PATH!, HOME: scratch, TMPDIR: scratch, NODE_OPTIONS: process.env.NODE_OPTIONS ?? "", ...ENV, ...env },
  });
  return { status: r.status, out: `${r.stdout}${r.stderr}` };
}

beforeAll(async () => {
  await makeAppDb(APP_URL, [
    { uid: OWNER, status: "active", db: "lazyboy", admin: true },
    { uid: A, status: "active", db: `lb-u-${A}` },
    { uid: B, status: "active", db: `lb-u-${B}` },
    { uid: RECONNECT, status: "needs_reconnect", db: `lb-u-${RECONNECT}` },
    { uid: DELETING, status: "deleting", db: `lb-u-${DELETING}` },
    { uid: DELETED, status: "deleted", db: `lb-u-${DELETED}` },
    { uid: PROVISIONING, status: "provisioning", db: `lb-u-${PROVISIONING}` },
  ]);
  // The refused users get no store file: their refusal comes before any open.
  await makeStore(REM_URL, OWNER);
  await makeStore(storeUrl(A), A);
  await makeStore(storeUrl(B), B);
}, 60_000);

describe("71740 A8: scriptUser resolves a friend through the app database", () => {
  it("each friend resolves to their own users row's database; the admin stays on lazyboy", async () => {
    expect(await su.scriptUser(["--user", A], ENV)).toEqual({ uid: A, admin: false, dbName: `lb-u-${A}` });
    expect(await su.scriptUser(["--user", B], ENV)).toEqual({ uid: B, admin: false, dbName: `lb-u-${B}` });
    expect(await su.scriptUser(["--user", RECONNECT], ENV)).toEqual({ uid: RECONNECT, admin: false, dbName: `lb-u-${RECONNECT}` });
    expect(await su.scriptUser(["--user", OWNER], ENV)).toEqual({ uid: OWNER, admin: true, dbName: "lazyboy" });
    expect(await su.scriptStore({ uid: A, admin: false, dbName: `lb-u-${A}` }, ENV)).toEqual({ url: storeUrl(A), authToken: undefined });
    expect(await su.scriptStore({ uid: B, admin: false, dbName: `lb-u-${B}` }, ENV)).toEqual({ url: storeUrl(B), authToken: undefined });
    expect(await su.scriptStore({ uid: OWNER, admin: true, dbName: "lazyboy" }, ENV)).toEqual({ url: REM_URL, authToken: undefined });
  });

  it("refuses an unknown, provisioning, deleting or deleted uid, naming why", async () => {
    await expect(su.scriptUser(["--user", UNKNOWN], ENV)).rejects.toThrow(`no user ${UNKNOWN} in ${APP_URL}`);
    await expect(su.scriptUser(["--user", PROVISIONING], ENV)).rejects.toThrow(`${PROVISIONING} is provisioning`);
    await expect(su.scriptUser(["--user", DELETING], ENV)).rejects.toThrow(`${DELETING} is deleting`);
    await expect(su.scriptUser(["--user", DELETED], ENV)).rejects.toThrow(`${DELETED} is deleted`);
    await expect(su.scriptUser(["--user", DELETED], ENV)).rejects.toBeInstanceOf(su.ScriptUserError);
  });

  it("an admin-only script refuses a friend before any app database read", async () => {
    const none = { ...ENV, TURSO_DATABASE_URL: `file:${path.join(scratch, "nowhere", "rem.db")}` };
    await expect(su.scriptUser(["--user", A], none, { adminOnly: true })).rejects.toThrow(`${A} is not the admin`);
    expect(existsSync(path.join(scratch, "nowhere"))).toBe(false);
  });

  it("no app database: refused, and none is created", async () => {
    const dir = path.join(scratch, "empty");
    mkdirSync(dir);
    const env = { ...ENV, TURSO_DATABASE_URL: `file:${path.join(dir, "rem.db")}` };
    await expect(su.scriptUser(["--user", A], env)).rejects.toThrow(`no user ${A}: there is no app database at file:${dir}/app.db`);
    expect(existsSync(path.join(dir, "app.db"))).toBe(false);
  });

  it("a non-admin row naming lazyboy is refused; a friend's missing store file is refused, not created", async () => {
    const dir = mkdtempSync(path.join(scratch, "odd-"));
    const app = `file:${path.join(dir, "app.db")}`;
    await makeAppDb(app, [
      { uid: A, status: "active", db: "lazyboy" },
      { uid: B, status: "active", db: `lb-u-${B}` },
    ]);
    const env = { ...ENV, APP_DATABASE_URL: app, STORE_URL_TEMPLATE: `file:${path.join(dir, "{db}.db")}` };
    await expect(su.scriptUser(["--user", A], env)).rejects.toThrow("names lazyboy, the admin's database");
    const b = await su.scriptUser(["--user", B], env);
    await expect(su.scriptStore(b, env)).rejects.toThrow(`no database for ${B}`);
    expect(existsSync(path.join(dir, `lb-u-${B}.db`))).toBe(false);
  });

  it("the mode: local files whenever TURSO_DATABASE_URL or APP_DATABASE_URL is a file, else the platform", () => {
    expect(su.scriptAppDb(ENV)).toEqual({ kind: "file", url: APP_URL });
    expect(su.scriptAppDb(processEnv({ TURSO_DATABASE_URL: "https://lazyboy-x.example", APP_DATABASE_URL: APP_URL }))).toEqual({ kind: "file", url: APP_URL });
    expect(su.scriptAppDb(processEnv({ TURSO_DATABASE_URL: "https://lazyboy-x.example" }))).toEqual({ kind: "platform" });
  });
});

describe("71740 A8: on Rem's terminal, the app database and the friend's store come through the platform", () => {
  const SECRET = "PLATFORM-SECRET-do-not-print";
  const dbs: Record<string, string> = { "lazyboy-app": "lazyboy-app-remtbkv.example", [`lb-u-${A}`]: `lb-u-${A}-remtbkv.example` };
  const calls: string[] = [];
  const deps = {
    env: {},
    platformToken: () => SECRET,
    fetch: async (url: string, init: RequestInit) => {
      const p = url.replace("https://api.turso.tech/v1/organizations/remtbkv", "");
      calls.push(`${init.method} ${p}`);
      const one = /^\/databases\/([^/?]+)$/.exec(p);
      if (init.method === "GET" && one) {
        return dbs[one[1]] ? Response.json({ database: { Name: one[1], Hostname: dbs[one[1]] } }) : Response.json({}, { status: 404 });
      }
      const tok = /^\/databases\/([^/]+)\/auth\/tokens\?expiration=1h&authorization=(full-access|read-only)$/.exec(p);
      if (init.method === "POST" && tok) return Response.json({ jwt: `jwt-${tok[1]}-${tok[2]}` });
      return Response.json({ error: "unscripted" }, { status: 500 });
    },
    open: (url: string) => {
      expect(url).toBe("https://lazyboy-app-remtbkv.example");
      return createClient({ url: APP_URL, intMode: "number" });
    },
  };
  const remote = processEnv({ OWNER_UID: OWNER, TURSO_DATABASE_URL: "https://lazyboy-remtbkv.example", TURSO_AUTH_TOKEN: "rem-token" });

  it("a friend: lazyboy-app read on a read-only token, their database on a full-access one", async () => {
    const user = await su.scriptUser(["--user", A], remote, {}, deps);
    expect(user).toEqual({ uid: A, admin: false, dbName: `lb-u-${A}` });
    expect(await su.scriptStore(user, remote, deps)).toEqual({
      url: `https://lb-u-${A}-remtbkv.example`,
      authToken: `jwt-lb-u-${A}-full-access`,
    });
    expect(calls).toEqual([
      "GET /databases/lazyboy-app",
      "POST /databases/lazyboy-app/auth/tokens?expiration=1h&authorization=read-only",
      `GET /databases/lb-u-${A}`,
      `POST /databases/lb-u-${A}/auth/tokens?expiration=1h&authorization=full-access`,
    ]);
  });

  it("a friend whose database Turso lacks is refused; the admin touches no platform", async () => {
    const user = await su.scriptUser(["--user", B], remote, {}, deps);
    await expect(su.scriptStore(user, remote, deps)).rejects.toThrow(`Turso has no database lb-u-${B} for ${B}`);
    calls.length = 0;
    const rem = await su.scriptUser(["--user", OWNER], remote, {}, deps);
    expect(await su.scriptStore(rem, remote, deps)).toEqual({ url: "https://lazyboy-remtbkv.example", authToken: "rem-token" });
    expect(calls).toEqual([]);
  });
});

describe("71740 A8: every store script runs for a friend, on that friend's database", { timeout: 60_000 }, () => {
  const listened = async (uid: string) =>
    (await q(uid === OWNER ? REM_URL : storeUrl(uid), "PRAGMA table_info(plays)")).some((c) => c.name === "listened_ms")
      ? (await q(uid === OWNER ? REM_URL : storeUrl(uid), "SELECT COUNT(*) AS n FROM plays WHERE listened_ms IS NOT NULL"))[0].n
      : "no column";

  it("migrate-skip-rule.mjs (dry run) reads A's three plays", () => {
    const r = run("migrate-skip-rule.mjs", ["--user", A]);
    expect(r.status, r.out).toBe(0);
    expect(r.out).toMatch(/plays \(non-backfill\)\s+3\n/);
  });

  it("fill-listened-ms.mjs writes A's plays and no one else's", async () => {
    const r = run("fill-listened-ms.mjs", ["--user", A]);
    expect(r.status, r.out).toBe(0);
    expect(await listened(A)).toBe(3);
    expect(await listened(B)).toBe("no column");
    expect(await listened(OWNER)).toBe("no column");
  });

  it("verify-derived.mjs checks A's three plays (a store naming another owner would exit 2)", () => {
    const r = run("verify-derived.mjs", ["--user", A], { VERIFY_RECHECK_MS: "0" });
    expect(r.status === 0 || r.status === 1, r.out).toBe(true);
    expect(r.out).toMatch(/skipped\s+OK\s+3 plays agree/);
    expect(r.out).not.toMatch(/belongs to/);
  });

  it("import-extended-history.mjs imports into A's store with --window, and refuses a friend without one", async () => {
    const dir = path.join(scratch, "export");
    mkdirSync(dir, { recursive: true });
    const row = (ts: string, id: string) => ({
      ts,
      ms_played: 120000,
      spotify_track_uri: `spotify:track:${id}`,
      master_metadata_track_name: `Song ${id}`,
      master_metadata_album_artist_name: "Artist",
      master_metadata_album_album_name: "Album",
    });
    writeFileSync(path.join(dir, "Streaming_History_Audio_2025.json"), JSON.stringify([row("2025-06-01T10:00:00Z", "x1")]));
    const bare = run("import-extended-history.mjs", [dir, "--user", A]);
    expect(bare.status, bare.out).toBe(2);
    expect(bare.out).toMatch(/--window/);
    const r = run("import-extended-history.mjs", [dir, "--user", A, "--window", "2025-01-01T00:00:00Z/2025-12-31T00:00:00Z"]);
    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain("1 inserted");
    expect((await q(storeUrl(A), "SELECT COUNT(*) AS n FROM plays WHERE track_id = 'x1'"))[0].n).toBe(1);
    expect((await q(storeUrl(B), "SELECT COUNT(*) AS n FROM plays WHERE track_id = 'x1'"))[0].n).toBe(0);
    expect((await q(REM_URL, "SELECT COUNT(*) AS n FROM plays WHERE track_id = 'x1'"))[0].n).toBe(0);
  });

  it("backfill-scan.mjs (dry run) reads B's playlists, then stops at its own 70-playlist guard (Rem's Scan folder)", () => {
    const r = run("backfill-scan.mjs", ["--user", B]);
    expect(r.status, r.out).toBe(1);
    expect(r.out).toContain("Scan playlists matched: 0 (expect 70)");
    expect(r.out).not.toMatch(/belongs to/);
  });

  it("bench-reads.mjs cold reads B's store; its replica modes, Rem's local copy, refuse a friend", () => {
    const r = run("bench-reads.mjs", ["cold", "--user", B]);
    expect(r.status, r.out).toBe(0);
    const json = r.out.split("\n").find((l) => l.startsWith("{"));
    expect(JSON.parse(json!).historyRows, r.out).toBe(2);
    const m = run("bench-reads.mjs", ["main", "--user", B]);
    expect(m.status, m.out).toBe(2);
    expect(m.out).toMatch(/replica/);
  });

  it("np-latency.mjs reads B's plays", async () => {
    const tele = `file:${path.join(scratch, "telemetry.db")}`;
    const c = createClient({ url: tele });
    await c.execute("CREATE TABLE IF NOT EXISTS client_metrics (ts INTEGER, session TEXT, event TEXT, value REAL, meta TEXT, user_id TEXT)");
    c.close();
    const r = run("np-latency.mjs", ["--user", B, "--since", "2026-01-01T00:00:00Z"], { TELEMETRY_DATABASE_URL: tele });
    expect(r.status, r.out).toBe(0);
    expect(r.out).not.toMatch(/belongs to/);
  });

  it("the admin-only scripts refuse a friend", () => {
    for (const [script, args] of [
      ["backfill-from-backstop.mjs", [path.join(scratch, "none.jsonl")]],
      ["phase1-meta-keys.mjs", []],
    ] as const) {
      const r = run(script, [...args, "--user", A]);
      expect(r.status, r.out).toBe(2);
      expect(r.out).toContain(`${A} is not the admin`);
    }
  });

  it("refusals exit 2 before any store opens", () => {
    for (const [uid, why] of [
      [UNKNOWN, `no user ${UNKNOWN} in ${APP_URL}`],
      [DELETING, `${DELETING} is deleting`],
      [DELETED, `${DELETED} is deleted`],
      [PROVISIONING, `${PROVISIONING} is provisioning`],
    ]) {
      const r = run("verify-derived.mjs", ["--user", uid]);
      expect(r.status, r.out).toBe(2);
      expect(r.out).toContain(why);
    }
  });

  it("a row pointing A at B's database is refused by the owner check", async () => {
    const dir = mkdtempSync(path.join(scratch, "swap-"));
    const app = `file:${path.join(dir, "app.db")}`;
    await makeAppDb(app, [{ uid: A, status: "active", db: `lb-u-${B}` }]);
    const r = run("verify-derived.mjs", ["--user", A], { APP_DATABASE_URL: app });
    expect(r.status, r.out).toBe(2);
    expect(r.out).toContain(`this database belongs to ${B}, not ${A}`);
  });
});
