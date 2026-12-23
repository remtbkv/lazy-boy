// scripts/invite.mjs and scripts/user.mjs (PLAN.md §12.1-12.3; RULINGS Oct 15 12:46 PM) against a
// scripted Turso Platform API and local database files: no Keychain, no network. The app database
// is the same file the runtime's app-db.ts opens, so a request made by the form, approved by the
// script and claimed by a sign-in runs end to end.
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createClient, type Client } from "@libsql/client";
import { randomBytes } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createJoinRequest } from "@/lib/app-db";
import { resolveSignIn } from "@/lib/identity-read";
import { joinTokenHash } from "@/lib/request-cookie";
import { appTokenStore } from "@/lib/token-store-app";
import { main as inviteMain } from "../../scripts/invite.mjs";
import { main as userMain } from "../../scripts/user.mjs";
import { failingLookUpsAndDeletes, freshAppDb, listsAfterACopysDeleteFailed, listsAfterAStoppedRun, listsWithoutTheUid, seedApprovedInvite, seedUser } from "./harness";

// Loosened: the script's inferred parameter types (env: ProcessEnv) reject these tests' partial fakes.
const invite = inviteMain as (...args: unknown[]) => ReturnType<typeof inviteMain>;
const user = userMain as (...args: unknown[]) => ReturnType<typeof userMain>;

const SECRET = "PLATFORM-SECRET-do-not-print";
const ADMIN = "aaaaaaaaaaaa";
let db: ReturnType<typeof freshAppDb>;
let dir: string;
let dbs: Record<string, { Hostname: string; group: string }>;
let calls: { method: string; path: string; auth: string | null }[];
let logs: string[];
let clock: number;
let failCreate: number;
let failList: boolean;
let failing: Map<string, () => Response>; // "GET <name>", "DELETE <name>" or "GET /databases": Turso's answer instead
let tele: Client;
const q = async (sql: string, args: Record<string, string | number | null> = {}) => (await db.raw().execute({ sql, args })).rows;
const fileFor = (host: string) => (host.startsWith("lazyboy-app-") ? db.url : `file:${path.join(dir, `${host}.db`)}`);

function deps(env: Record<string, string> = {}) {
  let n = 0;
  return {
    env: { TELEMETRY_DATABASE_URL: `file:${path.join(dir, "telemetry.db")}`, ...env },
    platformToken: () => SECRET,
    fetch: async (url: string, init: RequestInit) => {
      const p = url.replace("https://api.turso.tech/v1/organizations/remtbkv", "");
      const body = init.body ? JSON.parse(String(init.body)) : null;
      calls.push({ method: init.method ?? "GET", path: p, auth: new Headers(init.headers).get("authorization") });
      if (init.method === "GET" && p === "/databases") {
        if (failList) return Response.json({ error: "unavailable" }, { status: 503 });
        const list = failing.get("GET /databases");
        if (list) return list();
        return Response.json({ databases: Object.entries(dbs).map(([Name, d]) => ({ Name, ...d })) });
      }
      const one = /^\/databases\/([^/?]+)$/.exec(p);
      const fail = one && failing.get(`${init.method ?? "GET"} ${one[1]}`);
      if (fail) return fail();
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
        if (failCreate-- > 0) return Response.json({ error: "boom" }, { status: 500 });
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

const linkToken = () => /\/api\/join\/link\?t=([A-Za-z0-9_-]+)/.exec(logs.join("\n"))?.[1] ?? null;

beforeEach(async () => {
  db = freshAppDb();
  dir = mkdtempSync(path.join(tmpdir(), "lazyboy-scripts-"));
  dbs = { "lazyboy-app": { Hostname: "lazyboy-app-remtbkv.example", group: "default" } };
  calls = [];
  logs = [];
  clock = Date.now();
  failCreate = 0;
  failList = false;
  failing = new Map();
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

async function request(email: string) {
  const r = await createJoinRequest({ email, name: "Sam", agreed: true, now: clock });
  if (!r.ok) throw new Error(r.reason);
  return r.id;
}

describe("invite.mjs", () => {
  it("--list refuses inside a Claude Code session; prints the open requests for Rem", async () => {
    const rid = await request("sam@example.com");
    expect(await invite(["--list"], deps({ CLAUDECODE: "1" }))).toBe(2);
    expect(logs.join("\n")).not.toContain("sam@example.com");
    expect(await invite(["--list"], deps())).toBe(0);
    expect(logs.join("\n")).toContain(`${rid}  pending  sam@example.com  "Sam"`);
  });

  it("--list and --approve print a stored request's control and format characters escaped, never raw", async () => {
    // Lane 09's review: a row stored before the form refused them, or written by hand.
    await q(
      "INSERT INTO requests (id, email, name, status, created_at, status_at, terms_version) VALUES ('rrrrrrrrrrrr', :e, :n, 'pending', :t, :t, 'v')",
      { e: "x\u001b]0;pwn\u0007@example.com", n: "Sam\u009b2J\u202e", t: clock },
    );
    expect(await invite(["--list"], deps())).toBe(0);
    expect(await invite(["--approve", "rrrrrrrrrrrr"], deps())).toBe(0);
    const out = logs.join("\n");
    expect(out).not.toMatch(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u202e]/);
    expect(out).toContain("x\\u{1b}]0;pwn\\u{7}@example.com");
  });

  it("--approve provisions lb-u-<uid> at today's schema with its four keys, then the claim works end to end", async () => {
    const rid = await request("sam@example.com");
    expect(await invite(["--approve", rid], deps())).toBe(0);
    const [u] = await q("SELECT uid, status, spotify_id, db_name, account_id FROM users WHERE is_admin = 0");
    expect(u).toMatchObject({ status: "invited", spotify_id: `invite:${rid}`, account_id: null, db_name: `lb-u-${u.uid}` });
    expect(dbs[`lb-u-${u.uid}`]).toEqual({ Hostname: `lb-u-${u.uid}-remtbkv.example`, group: "default" });
    const friend = createClient({ url: fileFor(`lb-u-${u.uid}-remtbkv.example`) });
    const meta = Object.fromEntries((await friend.execute("SELECT key, value FROM meta")).rows.map((r) => [r.key, r.value]));
    expect(Object.keys(meta).sort()).toEqual(["min_reader", "owner_uid", "schema_version", "store_epoch"]);
    expect(meta.owner_uid).toBe(u.uid);
    expect((await friend.execute("SELECT count(*) AS n FROM sqlite_master WHERE type = 'table' AND name IN ('tracks','plays','contexts','meta','playlists','playlist_tracks','saved_tracks')")).rows[0].n).toBe(7);
    friend.close();
    const [r] = await q("SELECT status, uid, join_hash FROM requests WHERE id = :r", { r: rid });
    const token = linkToken();
    expect(r).toEqual({ status: "approved", uid: u.uid, join_hash: joinTokenHash(token!) });
    expect(logs.join("\n")).toContain("sam@example.com");
    expect(logs.join("\n")).not.toContain(SECRET);
    expect(calls.every((c) => c.auth === `Bearer ${SECRET}`)).toBe(true);

    const o = await resolveSignIn({ id: "sam-sp", account_id: "acct-sam" }, clock, rid);
    expect(o.kind === "allowed" && o.user.uid).toBe(u.uid);
  });

  it("--approve prints the User Management step first, then the message to paste (lane 71733, lane 71715 §1.4, §3)", async () => {
    const rid = await request("sam@example.com");
    expect(await invite(["--approve", rid], deps({ LAZYBOY_ORIGIN: "https://lazy.example" }))).toBe(0);
    const [u] = await q("SELECT uid FROM users WHERE is_admin = 0");
    const token = linkToken()!;
    expect(logs.slice(-3)).toEqual([
      "1. Spotify dashboard, the app, User Management: add sam@example.com (name and that e-mail), if you have not yet. Do it before you send the message below.",
      `2. Approved ${rid} as uid ${u.uid}. Paste this to them:`,
      `You're in. Open this on the device you'll use and tap Connect Spotify: https://lazy.example/api/join/link?t=${token} Good for 14 days.`,
    ]);
  });

  it("refuses once six people hold places (SEATS 6: Rem and five), and a request that is not open", async () => {
    for (const x of ["bbbbbbbbbbbb", "cccccccccccc", "dddddddddddd", "eeeeeeeeeeee", "ffffffffffff"]) await seedUser(db.raw(), { uid: x, status: "active" });
    await q("INSERT INTO requests (id, email, name, status, created_at, status_at, terms_version) VALUES ('rrrrrrrrrrrr', 'f@x.io', 'n', 'pending', 0, 0, 'v')");
    await expect(invite(["--approve", "rrrrrrrrrrrr"], deps())).rejects.toThrow(/6 places/);
    expect(await q("SELECT count(*) AS n FROM users")).toEqual([{ n: 6 }]);
    expect(Object.keys(dbs)).toEqual(["lazyboy-app"]);
    await expect(invite(["--approve", "mmmmmmmmmmmm"], deps())).rejects.toThrow(/no request/);
  });

  it("an approval racing another on the same request reserves nothing", async () => {
    const rid = await request("sam@example.com");
    // Another run's link landed first (its row not yet visible here).
    await q("UPDATE requests SET uid = 'qqqqqqqqqqqq' WHERE id = :r", { r: rid });
    await expect(invite(["--approve", rid], deps())).rejects.toThrow(/changed while approving/);
    expect(await q("SELECT count(*) AS n FROM users WHERE is_admin = 0")).toEqual([{ n: 0 }]);
    expect((await q("SELECT uid FROM requests WHERE id = :r", { r: rid }))[0].uid).toBe("qqqqqqqqqqqq");
  });

  it("a crash after the row is reserved leaves it provisioning; --approve resumes it, --revoke removes it", async () => {
    const rid = await request("sam@example.com");
    failCreate = 1;
    await expect(invite(["--approve", rid], deps())).rejects.toThrow(/create/);
    const [p] = await q("SELECT uid, status FROM users WHERE is_admin = 0");
    expect(p.status).toBe("provisioning");
    expect((await resolveSignIn({ id: "s", account_id: "acct-s" }, clock, rid)).kind).toBe("refused");
    expect(await invite(["--approve", rid], deps())).toBe(0);
    expect(await q("SELECT uid, status FROM users WHERE is_admin = 0")).toEqual([{ uid: p.uid, status: "invited" }]);

    expect(await invite(["--revoke", String(p.uid)], deps())).toBe(0);
    expect(await q("SELECT uid FROM users WHERE is_admin = 0")).toEqual([]);
    expect(await q("SELECT id FROM requests")).toEqual([]);
    expect(dbs[`lb-u-${p.uid}`]).toBeUndefined();
    expect(existsSync(fileFor(`lb-u-${p.uid}-remtbkv.example`).slice(5))).toBe(false);
  });

  it("--revoke refuses a claimed user and the admin; --decline deletes only a pending request", async () => {
    await seedUser(db.raw(), { uid: "bbbbbbbbbbbb", status: "active" });
    expect(await invite(["--revoke", "bbbbbbbbbbbb"], deps())).toBe(1);
    expect(await invite(["--revoke", ADMIN], deps())).toBe(1);
    const rid = await request("x@example.com");
    expect(await invite(["--decline", rid], deps())).toBe(0);
    expect(await q("SELECT id FROM requests")).toEqual([]);
  });
});

describe("user.mjs", () => {
  const lifecycle = async () => (await tele.execute("SELECT uid, action, by FROM lifecycle_log ORDER BY id")).rows.map((r) => `${r.action}:${r.uid}:${r.by}`);

  it("--disable ends sessions (epoch + 1), --enable restores, each one lifecycle line; never the admin", async () => {
    await seedUser(db.raw(), { uid: "bbbbbbbbbbbb", status: "active", epoch: 3 });
    expect(await user(["--disable", "bbbbbbbbbbbb"], deps())).toBe(0);
    expect((await q("SELECT status, session_epoch FROM users WHERE uid = 'bbbbbbbbbbbb'"))[0]).toEqual({ status: "disabled", session_epoch: 4 });
    expect(await user(["--enable", "bbbbbbbbbbbb"], deps())).toBe(0);
    expect((await q("SELECT status FROM users WHERE uid = 'bbbbbbbbbbbb'"))[0].status).toBe("active");
    await expect(user(["--disable", ADMIN], deps())).rejects.toThrow(/never the admin/);
    expect(await lifecycle()).toEqual(["disabled:bbbbbbbbbbbb:user.mjs", "enabled:bbbbbbbbbbbb:user.mjs"]);
  });

  it("refuses without the telemetry store, changing nothing", async () => {
    await seedUser(db.raw(), { uid: "bbbbbbbbbbbb", status: "active" });
    expect(await user(["--disable", "bbbbbbbbbbbb"], deps({ TELEMETRY_DATABASE_URL: "" }))).toBe(2);
    expect((await q("SELECT status FROM users WHERE uid = 'bbbbbbbbbbbb'"))[0].status).toBe("active");
  });

  it("--remove runs the deletion job from the Mac: database destroyed, rows gone, deleted after the window", async () => {
    const rid = await request("sam@example.com");
    await invite(["--approve", rid], deps());
    const o = await resolveSignIn({ id: "sam-sp", account_id: "acct-sam" }, clock, rid);
    const uid = o.kind === "allowed" ? o.user.uid : "";
    await appTokenStore().set(uid as never, { accessToken: "a", refreshToken: "r", expiresAt: 4_000_000_000 });
    // The three telemetry tables that hold one user's rows (/privacy's diagnostic logs).
    await tele.execute("CREATE TABLE api_log (id INTEGER PRIMARY KEY, ts INTEGER, path TEXT, user_id TEXT)");
    await tele.execute("CREATE TABLE client_metrics (id INTEGER PRIMARY KEY, ts INTEGER, event TEXT, user_id TEXT)");
    await tele.execute("CREATE TABLE cpu_meter (day TEXT NOT NULL, route TEXT NOT NULL, user_id TEXT NOT NULL, invocations INTEGER, updated_at INTEGER, PRIMARY KEY (day, route, user_id))");
    for (const u of [uid, ADMIN]) {
      await tele.execute({ sql: "INSERT INTO api_log (ts, path, user_id) VALUES (1, '/v1/me/player', ?)", args: [u] });
      await tele.execute({ sql: "INSERT INTO client_metrics (ts, event, user_id) VALUES (1, 'paint', ?)", args: [u] });
      await tele.execute({ sql: "INSERT INTO cpu_meter VALUES ('2026-10-16', 'page /home', ?, 3, 1)", args: [u] });
    }
    const teleOf = async (u: string) =>
      Promise.all(["api_log", "client_metrics", "cpu_meter"].map(async (t) => Number((await tele.execute({ sql: `SELECT count(*) AS n FROM ${t} WHERE user_id = ?`, args: [u] })).rows[0].n)));
    expect(await user(["--remove", uid], deps())).toBe(0);
    expect(await teleOf(uid)).toEqual([0, 0, 0]);
    expect(await teleOf(ADMIN)).toEqual([1, 1, 1]);
    expect((await q("SELECT status, db_name FROM users WHERE uid = :u", { u: uid }))[0]).toEqual({ status: "deleted", db_name: `deleted:${uid}` });
    expect(await q("SELECT count(*) AS n FROM user_tokens WHERE uid = :u", { u: uid })).toEqual([{ n: 0 }]);
    expect(await q("SELECT count(*) AS n FROM requests")).toEqual([{ n: 0 }]);
    expect(dbs[`lb-u-${uid}`]).toBeUndefined();
    expect(await lifecycle()).toEqual([`deleted:${uid}:user.mjs`]);
    expect(await user(["--remove", ADMIN], deps())).toBe(1);
  });

  it("--remove whose checks cannot run says nothing changed, and the health check's event stands until a run starts", async () => {
    const [B, C] = ["bbbbbbbbbbbb", "cccccccccccc"];
    await seedUser(db.raw(), { uid: B, status: "disabled" });
    await seedUser(db.raw(), { uid: C, status: "deleting" });
    failList = true;
    expect(await user(["--remove", B], deps())).toBe(1);
    expect(logs.filter((l) => l === `${B}: check pending, retrying`)).toHaveLength(4);
    expect(logs.at(-1)).toMatch(new RegExp(`^${B}: not started, nothing changed: .*run --remove again$`));
    expect((await q("SELECT status, session_epoch FROM users WHERE uid = :u", { u: B }))[0]).toEqual({ status: "disabled", session_epoch: 0 });
    expect(await q("SELECT uid, code, alarmed FROM events")).toEqual([{ uid: B, code: "deletion-stalled", alarmed: 0 }]);
    // A row step 1 already moved keeps the line it had: the daily chores retry it.
    expect(await user(["--remove", C], deps())).toBe(1);
    expect(logs.at(-1)).toBe(`${C}: still deleting; the daily chores retry it, or run --remove again`);
    failList = false;
    expect(await user(["--remove", B], deps())).toBe(0);
    expect((await q("SELECT status FROM users WHERE uid = :u", { u: B }))[0].status).toBe("deleted");
    // The stalled event is cleared; step 1 records friend-left for Rem (lane 71803, finding 71802-1).
    expect(await q("SELECT uid, code FROM events")).toEqual([{ uid: B, code: "friend-left" }]);
  });

  it("--remove deletes a user restored under a new name, and the original the restore left behind (PLAN §12.5)", async () => {
    const rid = await request("sam@example.com");
    await invite(["--approve", rid], deps());
    const o = await resolveSignIn({ id: "sam-sp", account_id: "acct-sam" }, clock, rid);
    const uid = o.kind === "allowed" ? o.user.uid : "";
    // §12.5 on the scripted Turso: the copy under lb-u-<uid>-r1 with a new store_epoch, db_name moved
    // to it, the original's owner_uid deleted.
    const from = `lb-u-${uid}`;
    const to = `${from}-r1`;
    dbs[to] = { Hostname: `${to}-remtbkv.example`, group: "default" };
    const orig = createClient({ url: fileFor(dbs[from].Hostname) });
    await orig.execute({ sql: "VACUUM INTO ?", args: [fileFor(dbs[to].Hostname).slice(5)] });
    await orig.execute("DELETE FROM meta WHERE key = 'owner_uid'");
    orig.close();
    const copy = createClient({ url: fileFor(dbs[to].Hostname) });
    await copy.execute("UPDATE meta SET value = 'restored' WHERE key = 'store_epoch'");
    copy.close();
    await q("UPDATE users SET db_name = :n WHERE uid = :u", { n: to, u: uid });

    expect(await user(["--remove", uid], deps())).toBe(0);
    expect(logs.join("\n")).toContain(`${uid}: deleted.`);
    expect(dbs[from]).toBeUndefined();
    expect(dbs[to]).toBeUndefined();
    for (const name of [from, to]) expect(existsSync(fileFor(`${name}-remtbkv.example`).slice(5))).toBe(false);
    expect((await q("SELECT status, db_name FROM users WHERE uid = :u", { u: uid }))[0]).toEqual({ status: "deleted", db_name: `deleted:${uid}` });
    expect(await q("SELECT count(*) AS n FROM requests")).toEqual([{ n: 0 }]);
    expect(await lifecycle()).toEqual([`deleted:${uid}:user.mjs`]);
    expect(Object.keys(dbs)).toEqual(["lazyboy-app"]);
  });
});

describe("--remove and --revoke over a Turso that answers the list and fails a look up or a DELETE", () => {
  // Lane 0520: each script builds its own deps over the Mac's client, and only a failed list was
  // tested, so a catch here on one database's look up or DELETE went unseen: the script said
  // "deleted" or "withdrew" with a friend's database left. Lane 0522: the cases then failed one name
  // and one answer per call, so such a catch keyed on a restore's name or on the answer went unseen.
  // A friend restored onto lb-u-<uid>-r1 (§12.5), the stripped original left; each look up and each
  // DELETE of the two failed a few ways (harness.ts failingLookUpsAndDeletes).
  const [B, D] = ["bbbbbbbbbbbb", "dddddddddddd"];
  async function userDb(name: string, owner: string | null): Promise<void> {
    dbs[name] = { Hostname: `${name}-remtbkv.example`, group: "default" };
    const c = createClient({ url: fileFor(dbs[name].Hostname) });
    await c.execute("CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT)");
    if (owner !== null) await c.execute({ sql: "INSERT INTO meta VALUES ('owner_uid', ?)", args: [owner] });
    c.close();
  }
  const restored = async (uid: string) => {
    await userDb(`lb-u-${uid}`, null);
    await userDb(`lb-u-${uid}-r1`, uid);
    await q("UPDATE users SET db_name = :n WHERE uid = :u", { n: `lb-u-${uid}-r1`, u: uid });
  };
  const left = (uid: string) => Object.keys(dbs).filter((n) => n.includes(uid)).sort();
  const bRow = async () => (await q("SELECT status, db_name FROM users WHERE uid = :u", { u: B }))[0];

  for (const { call, what, answer, kept } of failingLookUpsAndDeletes(B)) {
    const lookUp = call.startsWith("GET ");
    it(`--remove says ${lookUp ? "nothing changed" : "still deleting"}, keeping the database, when ${call} answers ${what}; then deletes`, async () => {
      await seedUser(db.raw(), { uid: B, status: "disabled" });
      await restored(B);
      failing.set(call, answer);
      expect(await user(["--remove", B], deps())).toBe(1);
      if (lookUp) expect(logs.at(-1)).toMatch(new RegExp(`^${B}: not started, nothing changed: `));
      else expect(logs.at(-1)).toBe(`${B}: still deleting; the daily chores retry it, or run --remove again`);
      expect(await bRow()).toEqual({ status: lookUp ? "disabled" : "deleting", db_name: `lb-u-${B}-r1` });
      expect(left(B)).toEqual(kept);
      failing.clear();
      expect(await user(["--remove", B], deps())).toBe(0);
      expect(await bRow()).toEqual({ status: "deleted", db_name: `deleted:${B}` });
      expect(left(B)).toEqual([]);
    });
  }

  for (const { call, what, answer, kept } of failingLookUpsAndDeletes(D)) {
    it(`--revoke withdraws nothing, exiting 1, when ${call} answers ${what}; then withdraws`, async () => {
      await q("INSERT INTO requests (id, email, name, status, created_at, status_at, terms_version) VALUES ('rrrrrrrrrrrd', 'd@example.com', 'n', 'pending', 0, 0, 't')");
      await seedApprovedInvite(db.raw(), { rid: "rrrrrrrrrrrd", uid: D, invitedAt: 0 });
      await restored(D);
      const rows = async () => [...(await q("SELECT status FROM users WHERE uid = :u", { u: D })), ...(await q("SELECT status FROM requests WHERE id = 'rrrrrrrrrrrd'"))];
      failing.set(call, answer);
      expect(await invite(["--revoke", D], deps())).toBe(1);
      expect(logs.at(-1)).toBe("not withdrawn: pending destroy");
      expect(await rows()).toEqual([{ status: "invited" }, { status: "approved" }]);
      expect(left(D)).toEqual(kept);
      failing.clear();
      expect(await invite(["--revoke", D], deps())).toBe(0);
      expect(logs.at(-1)).toBe(`withdrew ${D}`);
      expect(await rows()).toEqual([]);
      expect(left(D)).toEqual([]);
    });
  }

  // Lane 0522: a list Turso answers with a 200 naming none of the uid's databases hid the stripped
  // original from both scripts, which said "deleted" or "withdrew" with it left.
  for (const [what, answer] of listsWithoutTheUid(() => Object.keys(dbs), B)) {
    it(`--remove says nothing changed, keeping both databases, when the list answers ${what}; then deletes`, async () => {
      await seedUser(db.raw(), { uid: B, status: "disabled" });
      await restored(B);
      failing.set("GET /databases", answer);
      expect(await user(["--remove", B], deps())).toBe(1);
      expect(logs.at(-1)).toMatch(new RegExp(`^${B}: not started, nothing changed: `));
      expect(await bRow()).toEqual({ status: "disabled", db_name: `lb-u-${B}-r1` });
      expect(left(B)).toEqual([`lb-u-${B}`, `lb-u-${B}-r1`]);
      failing.clear();
      expect(await user(["--remove", B], deps())).toBe(0);
      expect(await bRow()).toEqual({ status: "deleted", db_name: `deleted:${B}` });
      expect(left(B)).toEqual([]);
    });
  }

  for (const [what, answer] of listsWithoutTheUid(() => Object.keys(dbs), D)) {
    it(`--revoke withdraws nothing, exiting 1, when the list answers ${what}; then withdraws`, async () => {
      await q("INSERT INTO requests (id, email, name, status, created_at, status_at, terms_version) VALUES ('rrrrrrrrrrrd', 'd@example.com', 'n', 'pending', 0, 0, 't')");
      await seedApprovedInvite(db.raw(), { rid: "rrrrrrrrrrrd", uid: D, invitedAt: 0 });
      await restored(D);
      failing.set("GET /databases", answer);
      expect(await invite(["--revoke", D], deps())).toBe(1);
      expect(logs.at(-1)).toBe("not withdrawn: pending destroy");
      expect(await q("SELECT status FROM requests WHERE id = 'rrrrrrrrrrrd'")).toEqual([{ status: "approved" }]);
      expect(left(D)).toEqual([`lb-u-${D}`, `lb-u-${D}-r1`]);
      failing.clear();
      expect(await invite(["--revoke", D], deps())).toBe(0);
      expect(left(D)).toEqual([]);
    });
  }

  // Lane 0524 (M7): a list naming the row's own -r1 but not the original was believed.
  const withoutTheOriginal = (uid: string) => () =>
    Response.json({ databases: Object.entries(dbs).filter(([n]) => n !== `lb-u-${uid}`).map(([Name, d]) => ({ Name, ...d })) });
  it("--remove says nothing changed, keeping both databases, when the list names the row's own -r1 and leaves out the original; then deletes", async () => {
    await seedUser(db.raw(), { uid: B, status: "disabled" });
    await restored(B);
    failing.set("GET /databases", withoutTheOriginal(B));
    expect(await user(["--remove", B], deps())).toBe(1);
    expect(logs.at(-1)).toMatch(new RegExp(`^${B}: not started, nothing changed: `));
    expect(await bRow()).toEqual({ status: "disabled", db_name: `lb-u-${B}-r1` });
    expect(left(B)).toEqual([`lb-u-${B}`, `lb-u-${B}-r1`]);
    failing.clear();
    expect(await user(["--remove", B], deps())).toBe(0);
    expect(left(B)).toEqual([]);
  });

  it("--revoke withdraws nothing, exiting 1, when the list names the row's own -r1 and leaves out the original; then withdraws", async () => {
    await q("INSERT INTO requests (id, email, name, status, created_at, status_at, terms_version) VALUES ('rrrrrrrrrrrd', 'd@example.com', 'n', 'pending', 0, 0, 't')");
    await seedApprovedInvite(db.raw(), { rid: "rrrrrrrrrrrd", uid: D, invitedAt: 0 });
    await restored(D);
    failing.set("GET /databases", withoutTheOriginal(D));
    expect(await invite(["--revoke", D], deps())).toBe(1);
    expect(logs.at(-1)).toBe("not withdrawn: pending destroy");
    expect(left(D)).toEqual([`lb-u-${D}`, `lb-u-${D}-r1`]);
    failing.clear();
    expect(await invite(["--revoke", D], deps())).toBe(0);
    expect(left(D)).toEqual([]);
  });

  // Lane 0524: step 2 destroys the row's own database first, and only that one was looked up by
  // name. So once one DELETE of the original had failed, the original was found only in the list,
  // and a list without it was believed: --remove said "deleted" and --revoke "withdrew" with the
  // original left. No test ran a list in that state, so a list failure swallowed into [] here went
  // unseen too. The original is now looked up by name whatever the list says. One DELETE of the
  // original fails, then the list answers each way (harness.ts listsAfterAStoppedRun).
  const page503 = () => new Response("<html><body><h1>503 Service Temporarily Unavailable</h1></body></html>", { status: 503 });
  const dRows = async () => [...(await q("SELECT status FROM users WHERE uid = :u", { u: D })), ...(await q("SELECT status FROM requests WHERE id = 'rrrrrrrrrrrd'"))];
  const invited = async () => {
    await q("INSERT INTO requests (id, email, name, status, created_at, status_at, terms_version) VALUES ('rrrrrrrrrrrd', 'd@example.com', 'n', 'pending', 0, 0, 't')");
    await seedApprovedInvite(db.raw(), { rid: "rrrrrrrrrrrd", uid: D, invitedAt: 0 });
  };

  for (const { what, answer } of listsAfterAStoppedRun(() => Object.keys(dbs), B)) {
    it(`--remove says still deleting, keeping the original, when its DELETE fails once and the list then answers ${what}; then deletes`, async () => {
      await seedUser(db.raw(), { uid: B, status: "disabled" });
      await restored(B);
      // The first DELETE of the original fails, after -r1's; from then on the list answers `what`.
      failing.set(`DELETE lb-u-${B}`, () => {
        failing.delete(`DELETE lb-u-${B}`);
        failing.set("GET /databases", answer);
        return page503();
      });
      expect(await user(["--remove", B], deps())).toBe(1);
      expect(logs.filter((l) => l === `${B}: destroy pending, retrying`)).toHaveLength(4);
      expect(logs.at(-1)).toBe(`${B}: still deleting; the daily chores retry it, or run --remove again`);
      expect(await bRow()).toEqual({ status: "deleting", db_name: `lb-u-${B}-r1` });
      expect(left(B)).toEqual([`lb-u-${B}`]);
      failing.clear();
      expect(await user(["--remove", B], deps())).toBe(0);
      expect(await bRow()).toEqual({ status: "deleted", db_name: `deleted:${B}` });
      expect(left(B)).toEqual([]);
    });
  }

  for (const { what, answer } of listsAfterAStoppedRun(() => Object.keys(dbs), D)) {
    it(`--revoke withdraws nothing, exiting 1, when the last run's DELETE of the original failed and the list answers ${what}; then withdraws`, async () => {
      await invited();
      await restored(D);
      failing.set(`DELETE lb-u-${D}`, page503);
      expect(await invite(["--revoke", D], deps())).toBe(1);
      expect(left(D)).toEqual([`lb-u-${D}`]);
      failing.clear();
      failing.set("GET /databases", answer);
      expect(await invite(["--revoke", D], deps())).toBe(1);
      expect(logs.at(-1)).toBe("not withdrawn: pending destroy");
      expect(await dRows()).toEqual([{ status: "invited" }, { status: "approved" }]);
      expect(left(D)).toEqual([`lb-u-${D}`]);
      failing.clear();
      expect(await invite(["--revoke", D], deps())).toBe(0);
      expect(logs.at(-1)).toBe(`withdrew ${D}`);
      expect(await dRows()).toEqual([]);
      expect(left(D)).toEqual([]);
    });
  }

  // Lane 0524 (K3, K4): with the original looked up by name, a list failure swallowed into [] waits
  // while it or the row's own database is there. A friend restored twice has a third, the first
  // restore's -r1, which only the list finds. Lane 0528: step 2 destroys it before those two, so no
  // stopped run leaves it without them; a run that believed a list leaving it out does (PLAN §12.3
  // step 2). --remove's first attempt then waits out the lease window and its next lists again; a
  // withdrawal is left there when Turso also answered the original's DELETE with a 503 page after
  // carrying it out. A failed list must still wait there, keeping -r1, and the list then finds it.
  const restoredTwice = async (uid: string) => {
    await userDb(`lb-u-${uid}`, null);
    await userDb(`lb-u-${uid}-r1`, null);
    await userDb(`lb-u-${uid}-r2`, uid);
    await q("UPDATE users SET db_name = :n WHERE uid = :u", { n: `lb-u-${uid}-r2`, u: uid });
  };
  const withoutTheCopy = (uid: string) => () =>
    Response.json({ databases: Object.entries(dbs).filter(([n]) => n !== `lb-u-${uid}-r1`).map(([Name, d]) => ({ Name, ...d })) });
  const goneThen503 = (name: string) => () => {
    rmSync(fileFor(dbs[name].Hostname).slice(5), { force: true });
    delete dbs[name];
    return page503();
  };

  for (const { what, answer } of listsAfterAStoppedRun(() => Object.keys(dbs), B).filter((l) => l.fails)) {
    it(`--remove of a friend restored twice says still deleting, keeping -r1, when its first list leaves -r1 out and the next answers ${what}; then finds -r1 and deletes`, async () => {
      await seedUser(db.raw(), { uid: B, status: "disabled" });
      await restoredTwice(B);
      failing.set("GET /databases", () => {
        failing.set("GET /databases", answer);
        return withoutTheCopy(B)();
      });
      expect(await user(["--remove", B], deps())).toBe(1);
      expect(logs.filter((l) => l.startsWith(`${B}: `)).slice(0, 4)).toEqual([
        `${B}: window pending, waiting out the lease window`,
        ...Array(3).fill(`${B}: destroy pending, retrying`),
      ]);
      expect(logs.at(-1)).toBe(`${B}: still deleting; the daily chores retry it, or run --remove again`);
      expect(await bRow()).toEqual({ status: "deleting", db_name: `lb-u-${B}-r2` });
      expect(left(B)).toEqual([`lb-u-${B}-r1`]);
      failing.clear();
      expect(await user(["--remove", B], deps())).toBe(0);
      expect(await bRow()).toEqual({ status: "deleted", db_name: `deleted:${B}` });
      expect(left(B)).toEqual([]);
    });
  }

  for (const { what, answer } of listsAfterAStoppedRun(() => Object.keys(dbs), D).filter((l) => l.fails)) {
    it(`--revoke of an invite restored twice withdraws nothing, exiting 1, when the last run believed a list without -r1 and its DELETE of the original was carried out but answered a 503 page, and the list answers ${what}; then finds -r1 and withdraws`, async () => {
      await invited();
      await restoredTwice(D);
      failing.set("GET /databases", withoutTheCopy(D));
      failing.set(`DELETE lb-u-${D}`, goneThen503(`lb-u-${D}`));
      expect(await invite(["--revoke", D], deps())).toBe(1);
      expect(left(D)).toEqual([`lb-u-${D}-r1`]);
      failing.clear();
      failing.set("GET /databases", answer);
      expect(await invite(["--revoke", D], deps())).toBe(1);
      expect(logs.at(-1)).toBe("not withdrawn: pending destroy");
      expect(await dRows()).toEqual([{ status: "invited" }, { status: "approved" }]);
      expect(left(D)).toEqual([`lb-u-${D}-r1`]);
      failing.clear();
      expect(await invite(["--revoke", D], deps())).toBe(0);
      expect(await dRows()).toEqual([]);
      expect(left(D)).toEqual([]);
    });
  }

  // Lane 0528: step 2 destroyed the two databases the job looks up by name first, so a run that
  // failed on the DELETE of a copy only the list finds left that copy alone, and a 200 list without
  // it, [] included, was believed: --remove said "deleted" and --revoke "withdrew" with it left. Such
  // copies now go first, so that run leaves every database, and the next waits on a list that leaves
  // out one looked up by name. The states are deletion-entry-points.test.ts's: restored twice, a
  // restore in flight on the original (which skips the list naming only the original, believed as
  // PLAN §12.3 step 2 says), and a second restore in flight.
  const STATES: { state: string; build: (uid: string) => Promise<void>; copy: string; row: string; rowAlone: boolean }[] = [
    { state: "restored twice", build: restoredTwice, copy: "-r1", row: "-r2", rowAlone: true },
    {
      state: "with a restore in flight on the original",
      build: async (uid) => {
        await userDb(`lb-u-${uid}`, uid);
        await userDb(`lb-u-${uid}-r1`, uid);
      },
      copy: "-r1",
      row: "",
      rowAlone: false,
    },
    {
      state: "restored once with a second restore in flight",
      build: async (uid) => {
        await restored(uid);
        await userDb(`lb-u-${uid}-r2`, uid);
      },
      copy: "-r2",
      row: "-r1",
      rowAlone: true,
    },
  ];
  for (const s of STATES) {
    const lists = (uid: string) =>
      listsAfterACopysDeleteFailed(() => Object.keys(dbs), { [uid]: `lb-u-${uid}${s.row}` }).filter((l) => s.rowAlone || l.what !== "the row's own database alone");

    for (const { what, answer } of lists(B)) {
      it(`--remove of a friend ${s.state} says still deleting, keeping every database, when the copy's DELETE fails once and the list then answers ${what}; then deletes`, async () => {
        await seedUser(db.raw(), { uid: B, status: "disabled" });
        await s.build(B);
        const all = left(B);
        failing.set(`DELETE lb-u-${B}${s.copy}`, () => {
          failing.delete(`DELETE lb-u-${B}${s.copy}`);
          failing.set("GET /databases", answer);
          return page503();
        });
        expect(await user(["--remove", B], deps())).toBe(1);
        expect(logs.at(-1)).toBe(`${B}: still deleting; the daily chores retry it, or run --remove again`);
        expect(await bRow()).toEqual({ status: "deleting", db_name: `lb-u-${B}${s.row}` });
        expect(left(B)).toEqual(all);
        failing.clear();
        expect(await user(["--remove", B], deps())).toBe(0);
        expect(await bRow()).toEqual({ status: "deleted", db_name: `deleted:${B}` });
        expect(left(B)).toEqual([]);
      });
    }

    for (const { what, answer } of lists(D)) {
      it(`--revoke of an invite ${s.state} withdraws nothing, exiting 1, when the last run's DELETE of the copy failed and the list answers ${what}; then withdraws`, async () => {
        await invited();
        await s.build(D);
        const all = left(D);
        failing.set(`DELETE lb-u-${D}${s.copy}`, page503);
        expect(await invite(["--revoke", D], deps())).toBe(1);
        failing.clear();
        failing.set("GET /databases", answer);
        expect(await invite(["--revoke", D], deps())).toBe(1);
        expect(logs.at(-1)).toBe("not withdrawn: pending destroy");
        expect(await dRows()).toEqual([{ status: "invited" }, { status: "approved" }]);
        expect(left(D)).toEqual(all);
        failing.clear();
        expect(await invite(["--revoke", D], deps())).toBe(0);
        expect(await dRows()).toEqual([]);
        expect(left(D)).toEqual([]);
      });
    }
  }
});
