// Lane 71770: scripts/invite.mjs runs from any branch of Rem's repo, with or without node_modules,
// on the variables `vercel env pull --environment=production <file>` writes (lane 71711 found it
// needed a production checkout with `npm ci`). Against a scripted Turso Platform API and local
// database files, as tests/isolation/invite-user-scripts.test.ts; no Keychain, no network.
//   - it imports only Node's built-ins, so a copy outside the repo loads;
//   - its embedded schemas equal src/lib/app-schema.ts and src/lib/user-schema.ts (a schema step on
//     a branch turns this red until invite.mjs follows), and it refuses an app database at any
//     other schema_version, and a friend database whose min_reader is above its user schema;
//   - --env reads the pulled file (its platform token, never the Keychain's), refuses a
//     non-production pull and an APP_DATABASE_URL naming another database;
//   - --dry-run writes nothing;
//   - no output carries a token: the platform token, a database token, or a friend's Spotify token;
//   - its own Hrana HTTP client (the path without node_modules) carries the whole flow, against a
//     Hrana server stand-in that @libsql/client's own HTTP client is checked against first.
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createClient, type Client } from "@libsql/client";
import { randomBytes } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { APP_SCHEMA_VERSION } from "@/lib/app-schema";
import { createJoinRequest } from "@/lib/app-db";
import { DELETION_SQL, OWNER_SQL } from "@/lib/deletion";
import { resolveSignIn } from "@/lib/identity-read";
import { joinTokenHash } from "@/lib/request-cookie";
import { appTokenStore } from "@/lib/token-store-app";
import * as userSchema from "@/lib/user-schema";
import * as inviteModule from "../scripts/invite.mjs";
import { freshAppDb, seedUser } from "./isolation/harness";

// The script's exports as this file uses them (TypeScript infers `main`'s deps from realDeps(),
// which a scripted world does not match).
type Rows = { rows: Record<string, unknown>[]; rowsAffected: number };
type Store = { execute(s: unknown): Promise<Rows>; batch(s: unknown[], mode?: string): Promise<Rows[]>; close(): void };
const invite = inviteModule as unknown as {
  main(argv: string[], deps: object): Promise<number>;
  httpStore(url: string, token: string, f: (u: string, i: RequestInit) => Promise<Response>): Store;
  parseEnvFile(text: string): Record<string, string>;
  APP_SCHEMA_VERSION: number;
  USER_SCHEMA_VERSION: number;
  USER_SCHEMA_STATEMENTS: readonly string[];
  userMetaStatement(uid: string, epoch: string): unknown;
  joinTokenHash(token: string): string;
  WITHDRAW_SQL: Record<string, string>;
  OWNER_SQL: Record<string, string>;
};

const SCRIPT = path.resolve(__dirname, "../scripts/invite.mjs");
const SECRET = "PLATFORM-SECRET-do-not-print";
const FILE_SECRET = "FILE-PLATFORM-SECRET-do-not-print";
const FRIEND_TOKEN = "FRIEND-SPOTIFY-BLOB-do-not-print";
const ADMIN = "aaaaaaaaaaaa";
let db: ReturnType<typeof freshAppDb>;
let dir: string;
let dbs: Record<string, { Hostname: string; group: string }>;
let calls: { method: string; path: string; auth: string | null }[];
let logs: string[];
let clock: number;
const q = async (sql: string, args: Record<string, string | number | null> = {}) => (await db.raw().execute({ sql, args })).rows;
const fileFor = (host: string) => (host.startsWith("lazyboy-app-") ? db.url : `file:${path.join(dir, `${host}.db`)}`);

// ── A Hrana v2 HTTP server stand-in over local files ────────────────────────────────────────
type HV = { type: string; value?: unknown; base64?: string };
const toH = (v: unknown): HV =>
  v === null || v === undefined
    ? { type: "null" }
    : typeof v === "number"
      ? Number.isInteger(v)
        ? { type: "integer", value: String(v) }
        : { type: "float", value: v }
      : typeof v === "string"
        ? { type: "text", value: v }
        : { type: "blob", base64: Buffer.from(v as ArrayBuffer).toString("base64") };
const fromH = (v: HV): unknown => (v.type === "null" ? null : v.type === "integer" ? Number(v.value) : v.type === "blob" ? Buffer.from(v.base64!, "base64") : v.value);
type HStmt = { sql?: string; sql_id?: number; args?: HV[]; named_args?: { name: string; value: HV }[] };
type Cond = { type: string; step?: number; cond?: Cond; conds?: Cond[] };

/** The `fetch` a Hrana HTTP server answers: POST <host>/v2/pipeline, each request run on the
 *  host's local file through @libsql/client (vitest's alias: Turso's args rule). `seen` keeps
 *  each pipeline body. */
function hranaServer(clientFor: (host: string) => Client, seen: unknown[] = []) {
  const run = async (c: Client, s: HStmt, sqls: Map<number, string>) => {
    const args = s.named_args?.length ? Object.fromEntries(s.named_args.map((a) => [a.name, fromH(a.value)])) : (s.args ?? []).map(fromH);
    const rs = await c.execute({ sql: s.sql ?? sqls.get(s.sql_id!)!, args: args as never });
    return {
      cols: rs.columns.map((name) => ({ name, decltype: null })),
      rows: rs.rows.map((r) => rs.columns.map((_, i) => toH(r[i]))),
      affected_row_count: rs.rowsAffected,
      last_insert_rowid: null,
    };
  };
  return async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = input instanceof Request ? input : new Request(input, init);
    const url = new URL(req.url);
    if (req.method !== "POST" || url.pathname !== "/v2/pipeline") return new Response("not found", { status: 404 });
    const body = (await req.json()) as { requests: { type: string; sql?: string; sql_id?: number; stmt?: HStmt; batch?: { steps: { condition?: Cond; stmt: HStmt }[] } }[] };
    seen.push(body);
    const c = clientFor(url.host);
    const results = [];
    const sqls = new Map<number, string>();
    for (const r of body.requests) {
      if (r.type === "close") results.push({ type: "ok", response: { type: "close" } });
      else if (r.type === "store_sql" || r.type === "close_sql") {
        if (r.type === "store_sql") sqls.set(r.sql_id!, r.sql!);
        else sqls.delete(r.sql_id!);
        results.push({ type: "ok", response: { type: r.type } });
      }
      else if (r.type === "execute") {
        try {
          results.push({ type: "ok", response: { type: "execute", result: await run(c, r.stmt!, sqls) } });
        } catch (e) {
          results.push({ type: "error", error: { message: String((e as Error).message), code: "SQLITE_ERROR" } });
        }
      } else if (r.type === "batch") {
        const res: unknown[] = [];
        const errs: unknown[] = [];
        const ok = (k: Cond): boolean =>
          k.type === "ok" ? res[k.step!] != null : k.type === "error" ? errs[k.step!] != null : k.type === "not" ? !ok(k.cond!) : k.type === "and" ? k.conds!.every(ok) : k.conds!.some(ok);
        for (const [i, step] of r.batch!.steps.entries()) {
          res[i] = null;
          errs[i] = null;
          if (step.condition && !ok(step.condition)) continue;
          try {
            res[i] = await run(c, step.stmt, sqls);
          } catch (e) {
            errs[i] = { message: String((e as Error).message) };
          }
        }
        results.push({ type: "ok", response: { type: "batch", result: { step_results: res, step_errors: errs } } });
      } else results.push({ type: "error", error: { message: `unsupported ${r.type}` } });
    }
    return Response.json({ baton: null, base_url: null, results });
  };
}

function deps(env: Record<string, string> = {}, over: Record<string, unknown> = {}) {
  let n = 0;
  return {
    env,
    platformToken: () => SECRET,
    fetch: async (url: string, init: RequestInit) => {
      const p = url.replace("https://api.turso.tech/v1/organizations/remtbkv", "");
      const body = init.body ? JSON.parse(String(init.body)) : null;
      calls.push({ method: init.method ?? "GET", path: p, auth: new Headers(init.headers).get("authorization") });
      if (init.method === "GET" && p === "/databases") return Response.json({ databases: Object.keys(dbs).map((Name) => ({ Name })) });
      const one = /^\/databases\/([^/?]+)$/.exec(p);
      if (init.method === "GET" && one) {
        const d = dbs[one[1]];
        return d ? Response.json({ database: { Name: one[1], ...d } }) : Response.json({ error: "not found" }, { status: 404 });
      }
      if (init.method === "DELETE" && one) {
        if (!dbs[one[1]]) return Response.json({ error: "not found" }, { status: 404 });
        rmSync(fileFor(dbs[one[1]].Hostname).slice(5), { force: true });
        delete dbs[one[1]];
        return Response.json({ database: one[1] });
      }
      if (init.method === "POST" && p === "/databases") {
        dbs[body.name] = { Hostname: `${body.name}-remtbkv.example`, group: body.group };
        return Response.json({ database: { Name: body.name, Hostname: dbs[body.name].Hostname } });
      }
      const tok = /^\/databases\/([^/]+)\/auth\/tokens\?expiration=1h&authorization=(full-access|read-only)$/.exec(p);
      if (init.method === "POST" && tok) return Response.json({ jwt: `jwt-${tok[2]}-${tok[1]}` });
      return Response.json({ error: "unscripted" }, { status: 500 });
    },
    open: (url: string) => createClient({ url: fileFor(url.replace("https://", "")), intMode: "number" }),
    log: (s: string) => void logs.push(s),
    now: () => clock,
    randomBytes: (k: number) => {
      n++;
      return Buffer.alloc(k, n * 7 + 1);
    },
    sleep: async () => {},
    ...over,
  };
}

/** Everything the script printed or threw, for the no-token checks. */
async function run(argv: string[], d = deps()) {
  try {
    return { code: await invite.main(argv, d), out: logs.join("\n") };
  } catch (e) {
    return { code: -1, out: `${logs.join("\n")}\n${(e as Error).message}`, error: (e as Error).message };
  }
}

const linkToken = () => /\/api\/join\/link\?t=([A-Za-z0-9_-]+)/.exec(logs.join("\n"))?.[1] ?? null;

function envFile(lines: Record<string, string>): string {
  const p = path.join(dir, "prod.env");
  // As vercel 54.6.1 writes it (src/commands/env/pull.ts): the header, then sorted KEY="value".
  const body = Object.keys(lines)
    .sort()
    .map((k) => `${k}="${lines[k].replace(/\n/g, "\\n")}"`)
    .join("\n");
  writeFileSync(p, `# Created by Vercel CLI\n${body}\n`);
  return p;
}

beforeEach(async () => {
  db = freshAppDb();
  dir = mkdtempSync(path.join(tmpdir(), "lazyboy-71770-"));
  dbs = { "lazyboy-app": { Hostname: "lazyboy-app-remtbkv.example", group: "default" } };
  calls = [];
  logs = [];
  clock = Date.now();
  vi.stubEnv("TOKEN_KEYS", `v1:${randomBytes(32).toString("base64")}`);
  vi.stubEnv("SIGNUPS", "invite");
  vi.spyOn(console, "error").mockImplementation(() => {});
  await appTokenStore().get(ADMIN as never);
  await seedUser(db.raw(), { uid: ADMIN, status: "active", admin: true });
});
afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

async function request(email: string) {
  const r = await createJoinRequest({ email, name: "Sam", agreed: true, now: clock });
  if (!r.ok) throw new Error(r.reason);
  return r.id;
}

describe("invite.mjs stands alone", () => {
  it("imports only Node's built-ins, so a copy outside the repo, with no node_modules, loads and answers", () => {
    const src = readFileSync(SCRIPT, "utf8");
    const statics = [...src.matchAll(/^import\s[^;]*?from\s+"([^"]+)";/gm)].map((m) => m[1]);
    expect(statics.length).toBeGreaterThan(0);
    expect(statics.filter((s) => !s.startsWith("node:"))).toEqual([]);
    const away = path.join(dir, "elsewhere");
    mkdirSync(away);
    copyFileSync(SCRIPT, path.join(away, "invite.mjs"));
    let out = "";
    let status = 0;
    try {
      out = execFileSync(process.execPath, [path.join(away, "invite.mjs"), "--help"], { cwd: away, encoding: "utf8", env: { NODE_ENV: "test", PATH: process.env.PATH } });
    } catch (e) {
      const x = e as { status: number; stdout: string; stderr: string };
      status = x.status;
      out = `${x.stdout}${x.stderr}`;
    }
    expect(out).toContain("usage: invite.mjs");
    expect(status).toBe(2);
  });

  it("its schemas equal src/lib/app-schema.ts and src/lib/user-schema.ts, its join hash request-cookie.ts's, its withdrawal deletion.ts's", () => {
    expect(invite.APP_SCHEMA_VERSION).toBe(APP_SCHEMA_VERSION);
    expect(invite.USER_SCHEMA_VERSION).toBe(userSchema.USER_SCHEMA_VERSION);
    expect(invite.USER_SCHEMA_STATEMENTS).toEqual(userSchema.USER_SCHEMA_STATEMENTS);
    expect(invite.userMetaStatement("bbbbbbbbbbbb", "e1")).toEqual(userSchema.userMetaStatement("bbbbbbbbbbbb", "e1"));
    expect(invite.joinTokenHash("tok-1")).toBe(joinTokenHash("tok-1"));
    expect(invite.OWNER_SQL).toEqual(OWNER_SQL);
    expect(invite.WITHDRAW_SQL).toEqual({ readUser: DELETION_SQL.readUser, holdInvite: DELETION_SQL.holdInvite, releaseInvite: DELETION_SQL.releaseInvite, withdrawRequest: DELETION_SQL.withdrawRequest, withdraw: DELETION_SQL.withdraw });
  });

  it("refuses an app database at any other schema_version, for every command, changing nothing", async () => {
    const rid = await request("sam@example.com");
    for (const v of ["1", "3"]) {
      await q("UPDATE app_meta SET value = :v WHERE key = 'schema_version'", { v });
      for (const argv of [["--list"], ["--approve", rid], ["--revoke", "bbbbbbbbbbbb"], ["--decline", rid]]) {
        const r = await run(argv);
        expect(r.code, argv.join(" ")).toBe(-1);
        expect(r.error).toMatch(new RegExp(`lazyboy-app is at schema ${v} .*written for schema ${APP_SCHEMA_VERSION}: refusing`));
      }
    }
    await q("UPDATE app_meta SET value = :v WHERE key = 'schema_version'", { v: String(APP_SCHEMA_VERSION) });
    expect(await q("SELECT status, uid FROM requests")).toEqual([{ status: "pending", uid: null }]);
    expect(await q("SELECT count(*) AS n FROM users WHERE is_admin = 0")).toEqual([{ n: 0 }]);
    expect(Object.keys(dbs)).toEqual(["lazyboy-app"]);
    expect(calls.some((c) => c.method === "POST" && c.path === "/databases")).toBe(false);
  });

  it("refuses a friend database whose min_reader is above the user schema it writes", async () => {
    const rid = await request("sam@example.com");
    expect(await invite.main(["--approve", rid], deps())).toBe(0);
    const [u] = await q("SELECT uid FROM users WHERE is_admin = 0");
    const friend = createClient({ url: fileFor(`lb-u-${u.uid}-remtbkv.example`) });
    await friend.execute("UPDATE meta SET value = '9' WHERE key = 'min_reader'");
    friend.close();
    const r = await run(["--approve", rid]);
    expect(r.error).toMatch(/needs schema 9 code \(min_reader\).*writes schema 3: refusing/);
  });
});

describe("invite.mjs --env <file>", () => {
  it("reads vercel env pull's file: its platform token on every call, never the Keychain's, never printed", async () => {
    const rid = await request("sam@example.com");
    const file = envFile({
      APP_DATABASE_URL: "https://lazyboy-app-remtbkv.aws-us-east-1.turso.io",
      AUTH_SECRET: "x\ny",
      TURSO_PLATFORM_TOKEN: FILE_SECRET,
      VERCEL_ENV: "production",
    });
    const keychain = vi.fn(() => {
      throw new Error("the Keychain was read");
    });
    const d = deps({}, { platformToken: keychain, readFile: (p: string) => readFileSync(p, "utf8") });
    expect(await invite.main(["--env", file, "--list"], d)).toBe(0);
    expect(await invite.main(["--env", file, "--approve", rid], d)).toBe(0);
    expect(keychain).not.toHaveBeenCalled();
    expect(calls.length).toBeGreaterThan(0);
    expect(calls.every((c) => c.auth === `Bearer ${FILE_SECRET}`)).toBe(true);
    expect(logs.join("\n")).not.toContain(FILE_SECRET);
    expect(linkToken()).not.toBeNull();
    const [u] = await q("SELECT uid, status FROM users WHERE is_admin = 0");
    expect(u.status).toBe("invited");
    const o = await resolveSignIn({ id: "sam-sp", account_id: "acct-sam" }, clock, rid);
    expect(o.kind === "allowed" && o.user.uid).toBe(u.uid);
  });

  it("parses the file's escapes and quotes", () => {
    expect(invite.parseEnvFile('# Created by Vercel CLI\nA="x\\ny"\nB=""\nC=plain\nexport D="q"\n\n# c\n')).toEqual({ A: "x\ny", B: "", C: "plain", D: "q" });
  });

  it("refuses a pull of another environment and an APP_DATABASE_URL naming another database; an empty token falls back to the Keychain", async () => {
    const rid = await request("sam@example.com");
    const readFile = (p: string) => readFileSync(p, "utf8");
    const dev = envFile({ TURSO_PLATFORM_TOKEN: FILE_SECRET, VERCEL_ENV: "development" });
    expect((await run(["--env", dev, "--list"], deps({}, { readFile }))).error).toMatch(/development variables; pull production's/);
    const other = envFile({ TURSO_PLATFORM_TOKEN: FILE_SECRET, APP_DATABASE_URL: "https://lazyboy-app2-remtbkv.turso.io" });
    expect((await run(["--env", other, "--approve", rid], deps({}, { readFile }))).error).toMatch(/names lazyboy-app2-remtbkv, .*: refusing/);
    expect(await q("SELECT count(*) AS n FROM users WHERE is_admin = 0")).toEqual([{ n: 0 }]);
    const empty = envFile({ TURSO_PLATFORM_TOKEN: "", VERCEL_ENV: "production" });
    calls = [];
    expect(await invite.main(["--env", empty, "--list"], deps({}, { readFile }))).toBe(0);
    expect(logs.join("\n")).toContain("has no TURSO_PLATFORM_TOKEN value; using the Keychain item lazyboy-turso-platform");
    expect(calls.every((c) => c.auth === `Bearer ${SECRET}`)).toBe(true);
    expect((await run(["--env", path.join(dir, "absent.env"), "--list"], deps({}, { readFile }))).error).toMatch(/cannot read --env .*ENOENT/);
    // Inside the checkout (where Next would load it), refused before it is read.
    const reads = vi.fn(readFile);
    for (const p of [path.resolve(__dirname, "../.env.production.local"), path.resolve(__dirname, "../.env.local")]) {
      expect((await run([`--env=${p}`, "--list"], deps({}, { readFile: reads }))).error).toMatch(/is inside the repo: keep production's variables outside it/);
    }
    expect(reads).not.toHaveBeenCalled();
  });
});

describe("invite.mjs --dry-run", () => {
  it("--approve, --revoke and --decline print the plan and write nothing, on read-only tokens", async () => {
    const rid = await request("sam@example.com");
    expect(await invite.main(["--dry-run", "--approve", rid], deps())).toBe(0);
    expect(logs.join("\n")).toMatch(/dry run: would reserve a new uid for .*sam@example\.com\. Nothing changed\./);
    expect(await q("SELECT status, uid FROM requests")).toEqual([{ status: "pending", uid: null }]);
    expect(await q("SELECT count(*) AS n FROM users WHERE is_admin = 0")).toEqual([{ n: 0 }]);
    expect(calls.filter((c) => c.method !== "GET").map((c) => c.path)).toEqual(["/databases/lazyboy-app/auth/tokens?expiration=1h&authorization=read-only"]);

    expect(await invite.main(["--approve", rid], deps())).toBe(0);
    const [u] = await q("SELECT uid, status FROM users WHERE is_admin = 0");
    const before = await q("SELECT id, status, uid, join_hash FROM requests");
    calls = [];
    logs = [];
    expect(await invite.main(["--approve", rid, "--dry-run"], deps())).toBe(0);
    expect(logs.join("\n")).toMatch(new RegExp(`dry run: ${rid} holds uid ${u.uid} \\(invited\\); lb-u-${u.uid} exists`));
    expect(linkToken()).toBeNull();
    expect(await q("SELECT id, status, uid, join_hash FROM requests")).toEqual(before);

    logs = [];
    expect(await invite.main(["--dry-run", "--revoke", String(u.uid)], deps())).toBe(0);
    expect(logs.join("\n")).toContain(`dry run: would destroy lb-u-${u.uid}, then delete ${u.uid}'s users row (invited) and its request. Nothing changed.`);
    expect(dbs[`lb-u-${u.uid}`]).toBeDefined();
    expect(await q("SELECT uid, status FROM users WHERE is_admin = 0")).toEqual([u]);
    expect(calls.some((c) => c.method === "DELETE")).toBe(false);
    expect(calls.filter((c) => c.method === "POST").every((c) => c.path.endsWith("authorization=read-only"))).toBe(true);

    const rid2 = await request("kim@example.com");
    logs = [];
    expect(await invite.main(["--dry-run", "--decline", rid2], deps())).toBe(0);
    expect(logs.join("\n")).toContain(`dry run: would delete request ${rid2}. Nothing changed.`);
    expect(await q("SELECT count(*) AS n FROM requests WHERE id = :r", { r: rid2 })).toEqual([{ n: 1 }]);
  });
});

describe("invite.mjs prints no token", () => {
  it("a friend's Spotify token, the platform token and the database tokens appear in no output or error", async () => {
    const rid = await request("sam@example.com");
    await seedUser(db.raw(), { uid: "bbbbbbbbbbbb", status: "active" });
    await q("INSERT INTO user_tokens (uid, blob, expires_at, granted_at) VALUES ('bbbbbbbbbbbb', :b, 1, 1)", { b: FRIEND_TOKEN });
    const outs = [];
    for (const argv of [["--list"], ["--dry-run", "--approve", rid], ["--approve", rid], ["--revoke", "bbbbbbbbbbbb"], ["--approve", "mmmmmmmmmmmm"], ["--decline", rid]]) {
      outs.push((await run(argv)).out);
    }
    await q("UPDATE app_meta SET value = '3' WHERE key = 'schema_version'");
    outs.push((await run(["--list"])).out);
    const all = outs.join("\n");
    expect(all).toContain("sam@example.com");
    for (const secret of [FRIEND_TOKEN, SECRET, "jwt-"]) expect(all).not.toContain(secret);
    expect(readFileSync(SCRIPT, "utf8")).not.toMatch(/user_tokens/);
  });
});

describe("invite.mjs's own Hrana client (the path without node_modules)", () => {
  it("the stand-in server answers @libsql/client's own HTTP client as a file does", async () => {
    const seen: unknown[] = [];
    const local = createClient({ url: `file:${path.join(dir, "h.db")}`, intMode: "number" });
    const http = createClient({ url: "https://h.example", authToken: "t", intMode: "number", fetch: hranaServer(() => local, seen) as never });
    await http.execute("CREATE TABLE t (id TEXT PRIMARY KEY, n INTEGER, f REAL, z TEXT)");
    const [ins, sel] = await http.batch(
      [
        { sql: "INSERT INTO t (id, n, f, z) VALUES (:id, :n, :f, :z)", args: { id: "a", n: 1734567890123, f: 1.5, z: null } },
        { sql: "SELECT id, n, f, z FROM t WHERE id = ?", args: ["a"] },
      ],
      "write",
    );
    expect(ins.rowsAffected).toBe(1);
    expect(sel.rows.map((r) => ({ ...r }))).toEqual([{ id: "a", n: 1734567890123, f: 1.5, z: null }]);
    await expect(http.batch([{ sql: "INSERT INTO t (id) VALUES ('b')", args: [] }, "INSERT INTO t (id) VALUES ('a')"], "write")).rejects.toThrow(/UNIQUE/);
    expect((await http.execute("SELECT count(*) AS n FROM t")).rows[0].n).toBe(1);
    await expect(http.execute({ sql: "SELECT 1 WHERE 1 = :a", args: { a: 1, extra: 2 } })).rejects.toThrow();
    expect(seen.length).toBeGreaterThan(0);
    http.close();
    local.close();
  });

  it("httpStore speaks the same: execute, batch, a rolled-back batch, Turso's args rule, the token only in the header", async () => {
    const seen: unknown[] = [];
    const local = createClient({ url: `file:${path.join(dir, "h.db")}`, intMode: "number" });
    const auth: (string | null)[] = [];
    const server = hranaServer(() => local, seen);
    const s = invite.httpStore("https://h.example/", "DB-TOKEN-x", async (u: string, i: RequestInit) => {
      auth.push(new Headers(i.headers).get("authorization"));
      return server(u, i);
    });
    await s.execute("CREATE TABLE t (id TEXT PRIMARY KEY, n INTEGER, f REAL, z TEXT)");
    const [ins, sel] = await s.batch(
      [
        { sql: "INSERT INTO t (id, n, f, z) VALUES (:id, :n, :f, :z)", args: { id: "a", n: 1734567890123, f: 1.5, z: null } },
        { sql: "SELECT id, n, f, z FROM t WHERE id = ?", args: ["a"] },
      ],
      "write",
    );
    expect(ins.rowsAffected).toBe(1);
    expect(sel.rows).toEqual([{ id: "a", n: 1734567890123, f: 1.5, z: null }]);
    // The transaction @libsql/client 0.17.3 sends for batch(stmts, "write") over v2 (probed in
    // this lane): BEGIN IMMEDIATE, each statement on the previous step's ok, COMMIT on the last
    // one's, ROLLBACK unless COMMIT ran.
    const sent = seen as { requests: { type: string; batch?: { steps: { condition?: unknown; stmt: { sql?: string } }[] } }[] }[];
    const batch = sent.flatMap((b) => b.requests).find((r) => r.type === "batch")!.batch!;
    expect(batch.steps.map((x) => [x.condition ?? null, /^(BEGIN|COMMIT|ROLLBACK)/.test(x.stmt.sql ?? "") ? x.stmt.sql : "stmt"])).toEqual([
      [null, "BEGIN IMMEDIATE"],
      [{ type: "ok", step: 0 }, "stmt"],
      [{ type: "ok", step: 1 }, "stmt"],
      [{ type: "ok", step: 2 }, "COMMIT"],
      [{ type: "not", cond: { type: "ok", step: 3 } }, "ROLLBACK"],
    ]);
    let err: Error | null = null;
    await s.batch(["INSERT INTO t (id) VALUES ('b')", "INSERT INTO t (id) VALUES ('a')"], "write").catch((e: Error) => (err = e));
    expect(String(err)).toMatch(/UNIQUE/);
    expect((await s.execute("SELECT count(*) AS n FROM t")).rows).toEqual([{ n: 1 }]);
    await expect(s.execute({ sql: "SELECT 1 WHERE 1 = :a", args: { a: 1, extra: 2 } })).rejects.toThrow();
    const bad = invite.httpStore("https://h.example", "DB-TOKEN-x", async () => new Response("no", { status: 401 }));
    const e2 = await bad.execute("SELECT 1").catch((e: Error) => e);
    expect(String(e2)).toBe("Error: store h.example: HTTP 401");
    expect(auth.every((a) => a === "Bearer DB-TOKEN-x")).toBe(true);
    expect(JSON.stringify(seen)).not.toContain("DB-TOKEN-x");
    local.close();
  });

  it("carries the whole flow: approve, the claim, list, revoke", async () => {
    const files = new Map<string, Client>();
    const clientFor = (host: string) => {
      const url = fileFor(host);
      if (!files.has(url)) files.set(url, createClient({ url, intMode: "number" }));
      return files.get(url)!;
    };
    const server = hranaServer(clientFor);
    const d = deps({}, { open: (url: string, tok: string) => invite.httpStore(url, tok, server as never) });
    const rid = await request("sam@example.com");
    expect(await invite.main(["--approve", rid], d)).toBe(0);
    const [u] = await q("SELECT uid, status FROM users WHERE is_admin = 0");
    expect(u.status).toBe("invited");
    const friend = clientFor(`lb-u-${u.uid}-remtbkv.example`);
    const meta = Object.fromEntries((await friend.execute("SELECT key, value FROM meta")).rows.map((r) => [r.key, r.value]));
    expect(meta).toMatchObject({ owner_uid: u.uid, schema_version: "3", min_reader: "1" });
    expect((await q("SELECT join_hash FROM requests"))[0].join_hash).toBe(joinTokenHash(linkToken()!));
    expect(await invite.main(["--list"], d)).toBe(0);
    expect(logs.join("\n")).toContain(`${rid}  approved (uid ${u.uid}, invited)  sam@example.com  "Sam"`);
    for (const c of files.values()) c.close();
    files.clear();
    expect(await invite.main(["--revoke", String(u.uid)], d)).toBe(0);
    expect(await q("SELECT uid FROM users WHERE is_admin = 0")).toEqual([]);
    expect(dbs[`lb-u-${u.uid}`]).toBeUndefined();
    for (const c of files.values()) c.close();
  });
});
