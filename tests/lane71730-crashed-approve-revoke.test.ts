// Lane 71730, finding 71712-2: an `invite.mjs --approve` that stops after it created lb-u-<uid>
// and before it wrote meta.owner_uid (a token mint fails, a schema statement fails, Ctrl-C)
// leaves a `provisioning` row and a database with no owner. `--revoke <uid>`, documented as the
// way to remove a crashed approval, answered `refused owner-mismatch`, and so did the 14-day
// expiry, every day. A `provisioning` row's own database with no owner_uid is the one its crashed
// approval made (the owner key is written last), so withdrawInvite now destroys it. A deletion
// (a claimed account) and an `invited` row still refuse an owner-less database.
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createClient, type Client } from "@libsql/client";
import { randomBytes } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createJoinRequest, execDeletionStatements } from "@/lib/app-db";
import { runDeletion, withdrawInvite, type DeletionDeps } from "@/lib/deletion";
import { appTokenStore } from "@/lib/token-store-app";
// @ts-expect-error -- plain-Node scripts with no type declarations
import { main as invite } from "../scripts/invite.mjs";
import { freshAppDb, seedApprovedInvite, seedUser } from "./isolation/harness";

const SECRET = "PLATFORM-SECRET-do-not-print";
const ADMIN = "aaaaaaaaaaaa";
let db: ReturnType<typeof freshAppDb>;
let dir: string;
let dbs: Record<string, { Hostname: string; group: string }>;
let logs: string[];
let clock: number;
let failToken: number;
let failMeta: number;
const q = async (sql: string, args: Record<string, string | number | null> = {}) => (await db.raw().execute({ sql, args })).rows;
const fileFor = (host: string) => (host.startsWith("lazyboy-app-") ? db.url : `file:${path.join(dir, `${host}.db`)}`);

// The scripted Platform API of tests/isolation/invite-user-scripts.test.ts, plus two crash points:
// the friend database's token mint (after create) and the meta insert (after the schema).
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
      if (init.method === "POST" && tok) {
        if (tok[1].startsWith("lb-u-") && failToken-- > 0) return Response.json({ error: "boom" }, { status: 500 });
        return Response.json({ jwt: `jwt-${tok[1]}` });
      }
      return Response.json({ error: "unscripted" }, { status: 500 });
    },
    open: (url: string) => {
      const c = createClient({ url: url.startsWith("file:") ? url : fileFor(url.replace("https://", "")), intMode: "number" });
      const execute = c.execute.bind(c);
      c.execute = (async (s: Parameters<Client["execute"]>[0]) => {
        const sql = typeof s === "string" ? s : s.sql;
        if (/^\s*INSERT INTO meta/.test(sql) && failMeta-- > 0) throw new Error("meta insert: boom");
        return execute(s);
      }) as Client["execute"];
      return c;
    },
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

beforeEach(async () => {
  db = freshAppDb();
  dir = mkdtempSync(path.join(tmpdir(), "lazyboy-71730-"));
  dbs = { "lazyboy-app": { Hostname: "lazyboy-app-remtbkv.example", group: "default" } };
  logs = [];
  clock = Date.now();
  failToken = 0;
  failMeta = 0;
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

describe("71712-2: --revoke removes an approval that crashed after it created the database", () => {
  it("crashed at the token mint (the database has no tables): --revoke withdraws the row, the request and the database", async () => {
    const rid = await request("sam@example.com");
    failToken = 1;
    await expect(invite(["--approve", rid], deps())).rejects.toThrow(/token/);
    const [p] = await q("SELECT uid, status FROM users WHERE is_admin = 0");
    expect(p.status).toBe("provisioning");
    expect(dbs[`lb-u-${p.uid}`]).toBeDefined();

    expect(await invite(["--revoke", String(p.uid)], deps())).toBe(0);
    expect(logs.join("\n")).toContain(`withdrew ${p.uid}`);
    expect(await q("SELECT uid FROM users WHERE is_admin = 0")).toEqual([]);
    expect(await q("SELECT id FROM requests")).toEqual([]);
    expect(dbs[`lb-u-${p.uid}`]).toBeUndefined();
  });

  it("crashed at the meta insert (schema applied, no owner_uid): --revoke withdraws it too", async () => {
    const rid = await request("sam@example.com");
    failMeta = 1;
    await expect(invite(["--approve", rid], deps())).rejects.toThrow(/meta insert/);
    const [p] = await q("SELECT uid, status FROM users WHERE is_admin = 0");
    expect(p.status).toBe("provisioning");
    const file = fileFor(`lb-u-${p.uid}-remtbkv.example`);
    const c = createClient({ url: file });
    expect((await c.execute("SELECT count(*) AS n FROM meta")).rows[0].n).toBe(0);
    c.close();

    expect(await invite(["--revoke", String(p.uid)], deps())).toBe(0);
    expect(await q("SELECT uid FROM users WHERE is_admin = 0")).toEqual([]);
    expect(dbs[`lb-u-${p.uid}`]).toBeUndefined();
    expect(existsSync(file.slice(5))).toBe(false);
  });
});

describe("71712-2: withdrawInvite's owner rule", () => {
  const U = "dddddddddddd";
  let owner: string | null;
  let destroyed: string[];
  const d = (): DeletionDeps => ({
    exec: execDeletionStatements,
    ownerOf: async () => owner,
    destroy: async (name) => void destroyed.push(name),
    telemetry: { deleteUser: async () => {}, appendLifecycle: async () => {} },
    now: () => clock,
    by: "test",
  });
  beforeEach(async () => {
    destroyed = [];
    await q("INSERT INTO requests (id, email, name, status, created_at, status_at, terms_version) VALUES ('rrrrrrrrrrrd', 'd@example.com', 'n', 'pending', 0, 0, 't')");
    await seedApprovedInvite(db.raw(), { rid: "rrrrrrrrrrrd", uid: U, invitedAt: 0 });
  });

  it("a provisioning row's own database with no owner_uid is destroyed and the row withdrawn", async () => {
    await q("UPDATE users SET status = 'provisioning' WHERE uid = :u", { u: U });
    owner = "";
    expect(await withdrawInvite(U, d())).toEqual({ kind: "done" });
    expect(destroyed).toEqual([`lb-u-${U}`]);
    expect(await q("SELECT uid FROM users WHERE uid = :u", { u: U })).toEqual([]);
  });

  it("still refuses another uid's database under a provisioning row, an owner-less one under an invited row, and an owner-less one in a deletion", async () => {
    await q("UPDATE users SET status = 'provisioning' WHERE uid = :u", { u: U });
    owner = "bbbbbbbbbbbb";
    expect(await withdrawInvite(U, d())).toEqual({ kind: "refused", reason: "owner-mismatch" });
    await q("UPDATE users SET status = 'invited' WHERE uid = :u", { u: U });
    owner = "";
    expect(await withdrawInvite(U, d())).toEqual({ kind: "refused", reason: "owner-mismatch" });
    await q("UPDATE users SET status = 'active', account_id = 'acct-d' WHERE uid = :u", { u: U });
    expect(await runDeletion(U, d())).toEqual({ kind: "refused", reason: "owner-mismatch" });
    expect(destroyed).toEqual([]);
    expect(await q("SELECT status FROM users WHERE uid = :u", { u: U })).toEqual([{ status: "active" }]);
  });
});
