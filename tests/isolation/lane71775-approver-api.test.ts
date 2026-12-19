// Lane 71775: the approver's API on the app database. GET /api/admin/requests?state=<s> and
// POST /api/admin/requests/<id> {action, note?}, behind x-approver-secret == APPROVER_SECRET.
// Pins: the secret check (unset or short 503, missing or wrong 401, right 200), that the answers
// hold only request rows (never a users, token, event or meta row), every (state, action) pair over
// HTTP against request-states.ts (409 and no write for each illegal one), the approval's
// provisioning (a database db.ts's remote open accepts, then the friend's claim and first request),
// the six places, the resume of an approval that died part-way, and what the approver's states do
// to /join and to the form's one-request-per-address rule.
import { existsSync } from "node:fs";
import path from "node:path";
import { createClient, type Client } from "@libsql/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { signedIn, useUserFiles } from "./user-dbs";
import { mintUid } from "@/lib/identity";
import { REQUEST_ACTIONS, REQUEST_STATES, nextRequestState } from "@/lib/request-states";

// Dozens of HTTP calls and a database provisioned per approval: minutes on a loaded machine.
vi.setConfig({ testTimeout: 120_000 });

const SECRET = "approver-test-secret-0123456789abcdef";
const NOW = Date.now();
let dir: string;
let app: Client;

beforeEach(async () => {
  dir = useUserFiles();
  vi.stubEnv("APPROVER_SECRET", SECRET);
  vi.stubEnv("SIGNUPS", "invite");
  // Lane 71796: every pair below runs under the e-mail channel, where the secret carries Rem's
  // decision too; the default push channel's refusals are lane71796-approver-secret.test.ts.
  vi.stubEnv("APPROVAL_CHANNEL", "email");
  vi.spyOn(console, "info").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  await (await import("@/lib/app-db")).seatsHeld(); // the production open creates the schema
  app = createClient({ url: process.env.APP_DATABASE_URL as string, intMode: "number" });
});
afterEach(() => {
  app.close();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const auth = (secret = SECRET) => ({ "x-approver-secret": secret });

async function get(state: string, headers: Record<string, string> = auth()): Promise<Response> {
  const { GET } = await import("@/app/api/admin/requests/route");
  return GET(new Request(`https://lazy.example/api/admin/requests?state=${state}`, { headers }));
}

async function post(id: string, body: unknown, headers: Record<string, string> = auth()): Promise<Response> {
  const { POST } = await import("@/app/api/admin/requests/[id]/route");
  return POST(
    new Request(`https://lazy.example/api/admin/requests/${id}`, {
      method: "POST",
      body: typeof body === "string" ? body : JSON.stringify(body),
      headers: { "content-type": "application/json", ...headers },
    }),
    { params: Promise.resolve({ id }) },
  );
}

const B32 = "abcdefghijklmnopqrstuvwxyz234567";
let seq = 0;
/** A fresh request id, uid-shaped. */
const rid = () => {
  let n = ++seq;
  let s = "";
  for (let i = 0; i < 12; i++) {
    s += B32[n % 32];
    n = Math.floor(n / 32);
  }
  return s;
};

async function seedRequest(id: string, status: string, o: { email?: string; createdAt?: number; uid?: string | null } = {}) {
  await app.execute({
    sql: `INSERT INTO requests (id, email, name, status, created_at, status_at, terms_version, uid)
          VALUES (:id, :email, :name, :status, :at, :at, 'v1', :uid)`,
    args: { id, email: o.email ?? `${id}@example.test`, name: `Friend ${id}`, status, at: o.createdAt ?? NOW - 1_000, uid: o.uid ?? null },
  });
}

async function seedHeldUsers(n: number) {
  for (let i = 0; i < n; i++) {
    const uid = `held${B32[i]}aaaaaaa`;
    await app.execute({
      sql: `INSERT INTO users (uid, account_id, spotify_id, db_name, status, status_at, is_admin, session_epoch, invited_at)
            VALUES (:uid, :aid, :sid, :db, 'active', 0, :admin, 0, 0)`,
      args: { uid, aid: `acct-${uid}`, sid: `sp-${uid}`, db: i === 0 ? "lazyboy" : `lb-u-${uid}`, admin: i === 0 ? 1 : 0 },
    });
  }
}

const statusOf = async (id: string) => (await app.execute({ sql: "SELECT status FROM requests WHERE id = :id", args: { id } })).rows[0]?.status;
const usersCount = async () => Number((await app.execute("SELECT count(*) AS n FROM users")).rows[0].n);

describe("the secret", () => {
  it("unset: 503 to every caller, the right header included, and nothing listed or moved", async () => {
    vi.stubEnv("APPROVER_SECRET", "");
    const id = rid();
    await seedRequest(id, "pending");
    const g = await get("pending");
    expect(g.status).toBe(503);
    expect(await g.text()).not.toContain(id);
    expect((await post(id, { action: "rem_ok" })).status).toBe(503);
    expect(await statusOf(id)).toBe("pending");
  });

  it("shorter than 32 characters: 503, as unset", async () => {
    vi.stubEnv("APPROVER_SECRET", "x".repeat(31));
    expect((await get("pending", auth("x".repeat(31)))).status).toBe(503);
    expect((await post(rid(), { action: "rem_ok" }, auth("x".repeat(31)))).status).toBe(503);
  });

  it("missing or wrong: 401 and no move; a bearer, a cookie or a prefix of the secret is not it", async () => {
    const id = rid();
    await seedRequest(id, "pending");
    const wrong: Record<string, string>[] = [
      {},
      auth("approver-test-secret-0123456789abcdeX"),
      auth(SECRET.slice(0, -1)),
      auth(`${SECRET}x`),
      { authorization: `Bearer ${SECRET}` },
      { cookie: `x-approver-secret=${SECRET}` },
    ];
    for (const h of wrong) {
      const g = await get("pending", h);
      expect(g.status, JSON.stringify(h)).toBe(401);
      expect(await g.text()).not.toContain(id);
      expect((await post(id, { action: "rem_ok" }, h)).status, JSON.stringify(h)).toBe(401);
    }
    expect(await statusOf(id)).toBe("pending");
  });

  it("right: 200 and the list", async () => {
    const id = rid();
    await seedRequest(id, "pending");
    const g = await get("pending");
    expect(g.status).toBe(200);
    expect(g.headers.get("cache-control")).toBe("no-store");
    expect(await g.json()).toEqual([{ id, name: `Friend ${id}`, email: `${id}@example.test`, createdAt: NOW - 1_000, state: "pending" }]);
  });
});

describe("the answers hold request rows and nothing else", () => {
  it("no users, token, event or meta row reaches a list or a move, in any state", async () => {
    const leak = "LEAK-71775";
    await app.batch(
      [
        `INSERT INTO users (uid, account_id, spotify_id, db_name, status, status_at, is_admin, session_epoch, invited_at)
         VALUES ('leakleakleak', '${leak}-acct', '${leak}-sid', 'lb-u-leakleakleak', 'active', 0, 0, 0, 0)`,
        `INSERT INTO user_tokens (uid, blob, expires_at, granted_at) VALUES ('leakleakleak', '${leak}-blob', 0, 0)`,
        `INSERT INTO events (at, uid, code) VALUES (0, 'leakleakleak', '${leak}-code')`,
        `INSERT INTO app_meta (key, value) VALUES ('${leak}-key', '${leak}-value')`,
        `INSERT INTO sync_state (uid, state, next_probe_at, last_error) VALUES ('leakleakleak', 'idle', 0, '${leak}-err')`,
      ],
      "write",
    );
    const ids: string[] = [];
    for (const s of REQUEST_STATES) {
      const id = rid();
      ids.push(id);
      await seedRequest(id, s);
    }
    for (const s of REQUEST_STATES) {
      const g = await get(s);
      const text = await g.text();
      expect(text).not.toContain(leak);
      expect(text).not.toContain("leakleakleak");
      const rows = JSON.parse(text) as Record<string, unknown>[];
      expect(rows.length, s).toBe(1);
      for (const r of rows) expect(Object.keys(r).sort()).toEqual(["createdAt", "email", "id", "name", "state"]);
    }
    for (const id of ids) {
      for (const a of REQUEST_ACTIONS) {
        if (a === "approve") continue; // provisions; its answer is pinned below
        const text = await (await post(id, { action: a })).text();
        expect(text).not.toContain(leak);
        expect(text).not.toContain("@example.test");
      }
    }
  });

  it("a state that is not one of the seven: 400, nothing listed", async () => {
    for (const s of ["", "PENDING", "deleted", "pending' OR 1=1 --"]) {
      const g = await get(encodeURIComponent(s));
      expect(g.status, s).toBe(400);
    }
  });
});

describe("every (state, action) pair over HTTP", () => {
  it("moves exactly as request-states.ts says, 409 and no write for each illegal one", async () => {
    let illegal = 0;
    for (const s of REQUEST_STATES) {
      for (const a of REQUEST_ACTIONS) {
        const id = rid();
        await seedRequest(id, s);
        const res = await post(id, { action: a, note: "test" });
        const body = (await res.json()) as Record<string, unknown>;
        const m = nextRequestState(s, a);
        const tag = `${s} --${a}`;
        if (m.kind === "illegal") {
          illegal++;
          expect(res.status, tag).toBe(409);
          expect(body, tag).toEqual({ error: "illegal transition", id, state: s, action: a });
          expect(await statusOf(id), tag).toBe(s);
        } else {
          expect(res.status, tag).toBe(200);
          expect(body, tag).toEqual({ id, state: m.to, changed: m.kind === "move" });
          expect(await statusOf(id), tag).toBe(m.to);
        }
      }
    }
    expect(illegal).toBe(22);
  }, 180_000);

  it("404 for no such request; 400 for a malformed id, body or action", async () => {
    expect((await post("zzzzzzzzzzzz", { action: "rem_ok" })).status).toBe(404);
    expect((await post("not-an-id", { action: "rem_ok" })).status).toBe(400);
    const id = rid();
    await seedRequest(id, "pending");
    expect((await post(id, "{not json")).status).toBe(400);
    expect((await post(id, { action: "delete" })).status).toBe(400);
    expect((await post(id, { action: "rem_ok", note: "x".repeat(5_000) })).status).toBe(400);
    expect((await post(id, null)).status).toBe(400);
    expect(await statusOf(id)).toBe("pending");
  });

  it("two passes racing the same move: one moves it, the other gets a repeat", async () => {
    const id = rid();
    await seedRequest(id, "pending");
    const [a, b] = await Promise.all([post(id, { action: "rem_ok" }), post(id, { action: "rem_ok" })]);
    const bodies = [await a.json(), await b.json()].map((x) => (x as { changed: boolean }).changed).sort();
    expect(bodies).toEqual([false, true]);
    expect(await statusOf(id)).toBe("rem_ok");
  });
});

describe("the approval provisions the friend", () => {
  it("pending -> rem_ok -> allowlisted -> approved; the database opens remotely; the claim and the first request work", async () => {
    const id = rid();
    await seedRequest(id, "pending", { email: "jo@example.test" });
    for (const [action, state] of [
      ["rem_ok", "rem_ok"],
      ["allowlisted", "allowlisted"],
      ["approve", "approved"],
    ]) {
      const res = await post(id, { action });
      expect(res.status, action).toBe(200);
      expect(await res.json()).toEqual({ id, state, changed: true });
    }
    const req = (await app.execute({ sql: "SELECT status, uid, join_hash FROM requests WHERE id = :id", args: { id } })).rows[0];
    expect(req.status).toBe("approved");
    expect(req.join_hash).toBeNull();
    const uid = String(req.uid);
    const user = (await app.execute({ sql: "SELECT status, account_id, db_name, is_admin, spotify_id FROM users WHERE uid = :uid", args: { uid } })).rows[0];
    expect(user).toMatchObject({ status: "invited", account_id: null, db_name: `lb-u-${uid}`, is_admin: 0, spotify_id: `invite:${id}` });

    // The database file, at the URL db.ts opens it by, with the four keys a REMOTE open checks.
    const file = path.join(dir, `lb-u-${uid}.db`);
    expect(existsSync(file)).toBe(true);
    const c = createClient({ url: `file:${file}`, intMode: "number" });
    const keys = Object.fromEntries(
      (await c.execute("SELECT key, value FROM meta WHERE key IN ('owner_uid', 'schema_version', 'min_reader', 'store_epoch')")).rows.map(
        (r) => [String(r.key), String(r.value)],
      ),
    );
    const tables = (await c.execute("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'plays'")).rows.length;
    c.close();
    const { openVerdict, USER_SCHEMA_VERSION } = await import("@/lib/db");
    expect(keys.owner_uid).toBe(uid);
    expect(keys.schema_version).toBe(String(USER_SCHEMA_VERSION));
    expect(keys.store_epoch).toMatch(/^[0-9a-f]{32}$/);
    expect(tables).toBe(1);
    expect(openVerdict(keys, uid, { local: false, mayApply: false }).kind).toBe("open");

    // /join shows Connect; the claim binds the account; the friend's first request opens the store.
    const db = await import("@/lib/app-db");
    expect(await db.requestState(id)).toEqual({ state: "approved", email: "jo@example.test" });
    expect(await db.claimInvite(id, "acct-jo", "sp-jo", Date.now())).toMatchObject({ uid, status: "active" });
    const store = await signedIn(mintUid(uid));
    expect(store).toBeTruthy();

    // An approval after the claim is refused, and changes nothing.
    const again = await post(id, { action: "approve" });
    expect(again.status).toBe(409);
    expect(await again.json()).toEqual({ id, state: "claimed", error: "illegal transition", action: "approve" });
  });

  it("refuses once six people hold places (Rem and five friends): 409 full, nothing reserved; the sixth place is given", async () => {
    const { SEATS } = await import("@/lib/app-db");
    expect(SEATS).toBe(6);
    await seedHeldUsers(5);
    const sixth = rid();
    await seedRequest(sixth, "allowlisted");
    expect(await (await post(sixth, { action: "approve" })).json()).toMatchObject({ state: "approved", changed: true });
    expect(await usersCount()).toBe(6);

    const seventh = rid();
    await seedRequest(seventh, "allowlisted");
    const res = await post(seventh, { action: "approve" });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "full", id: seventh, state: "allowlisted", action: "approve" });
    expect(await statusOf(seventh)).toBe("allowlisted");
    expect((await app.execute({ sql: "SELECT uid FROM requests WHERE id = :id", args: { id: seventh } })).rows[0].uid).toBeNull();
    expect(await usersCount()).toBe(6);
  });

  it("two approvals racing on one request: one place reserved, never a 409; a later one answers approved", async () => {
    const id = rid();
    await seedRequest(id, "allowlisted");
    const res = await Promise.all([post(id, { action: "approve" }), post(id, { action: "approve" })]);
    const statuses = res.map((r) => r.status).sort();
    expect(statuses[0]).toBe(200);
    expect([200, 500]).toContain(statuses[1]);
    expect(await usersCount()).toBe(1);
    expect(await (await post(id, { action: "approve" })).json()).toEqual({ id, state: "approved", changed: false });
  });

  it("an approval that died part-way resumes on the same uid; off a file template it needs the platform token", async () => {
    const id = rid();
    await seedRequest(id, "allowlisted");
    const fileTemplate = process.env.STORE_URL_TEMPLATE as string;
    vi.stubEnv("STORE_URL_TEMPLATE", "https://{db}-remtbkv.example.test");
    vi.stubEnv("TURSO_PLATFORM_TOKEN", "");
    const died = await post(id, { action: "approve" });
    expect(died.status).toBe(500);
    expect(await died.text()).not.toContain("TURSO");
    const half = (await app.execute({ sql: "SELECT r.status, r.uid, u.status AS us FROM requests r JOIN users u ON u.uid = r.uid WHERE r.id = :id", args: { id } })).rows[0];
    expect(half).toMatchObject({ status: "allowlisted", us: "provisioning" });

    vi.stubEnv("STORE_URL_TEMPLATE", fileTemplate);
    expect(await (await post(id, { action: "approve" })).json()).toEqual({ id, state: "approved", changed: true });
    const done = (await app.execute({ sql: "SELECT r.uid, u.status AS us FROM requests r JOIN users u ON u.uid = r.uid WHERE r.id = :id", args: { id } })).rows[0];
    expect(done).toEqual({ uid: half.uid, us: "invited" });
    expect(await usersCount()).toBe(1);
  });
});

describe("what the approver's states do elsewhere", () => {
  it("/join reads rem_ok, allowlisted and allowlist_blocked as waiting, and rejected as no request", async () => {
    const db = await import("@/lib/app-db");
    for (const s of ["pending", "rem_ok", "allowlisted", "allowlist_blocked"]) {
      const id = rid();
      await seedRequest(id, s, { email: `${s}@example.test` });
      expect(await db.requestState(id), s).toEqual({ state: "pending", email: `${s}@example.test` });
    }
    const r = rid();
    await seedRequest(r, "rejected");
    expect(await db.requestState(r)).toBeNull();
  });

  it("the form keeps one open request per address through the approver's steps; a rejected one frees it", async () => {
    const db = await import("@/lib/app-db");
    // Over an hour old, so the form's hourly cap does not answer first.
    const createdAt = NOW - 2 * 3_600_000;
    for (const s of ["rem_ok", "allowlisted", "allowlist_blocked", "approved"]) {
      const email = `open-${s}@example.test`;
      await seedRequest(rid(), s, { email, createdAt });
      expect(await db.createJoinRequest({ email, name: "", agreed: true, now: NOW }), s).toEqual({ ok: false, reason: "duplicate" });
    }
    await seedRequest(rid(), "rejected", { email: "again@example.test", createdAt });
    expect(await db.createJoinRequest({ email: "again@example.test", name: "", agreed: true, now: NOW })).toMatchObject({ ok: true });
  });

  it("the daily sweep deletes a rejected request after 14 days, as a pending one", async () => {
    const db = await import("@/lib/app-db");
    const old = NOW - db.INVITE_TTL_MS - 1;
    const [oldRejected, newRejected, oldPending, oldAllowlisted] = [rid(), rid(), rid(), rid()];
    await seedRequest(oldRejected, "rejected", { createdAt: old });
    await seedRequest(newRejected, "rejected");
    await seedRequest(oldPending, "pending", { createdAt: old });
    await seedRequest(oldAllowlisted, "allowlisted", { createdAt: old });
    const swept = await db.dailySweeps(NOW, 5 * 86_400_000);
    expect(swept.pendingRequests).toBe(2);
    expect(await statusOf(oldRejected)).toBeUndefined();
    expect(await statusOf(oldPending)).toBeUndefined();
    expect(await statusOf(newRejected)).toBe("rejected");
    expect(await statusOf(oldAllowlisted)).toBe("allowlisted");
  });
});

describe("ensureUserDatabase (Turso's Platform API, fetch scripted)", () => {
  it("creates lb-u-<uid> in group default when GET answers 404; nothing when it exists; refuses any other name", async () => {
    vi.stubEnv("TURSO_PLATFORM_TOKEN", "platform-test-token");
    const calls: { method: string; url: string; body: unknown }[] = [];
    const answers = [404, 200, 200];
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      calls.push({ method: init.method ?? "GET", url, body: init.body ? JSON.parse(String(init.body)) : null });
      return new Response(JSON.stringify({}), { status: answers.shift() ?? 500 });
    });
    const { ensureUserDatabase } = await import("@/lib/turso-platform");
    await ensureUserDatabase("lb-u-abcdefghijkl");
    expect(calls).toEqual([
      { method: "GET", url: "https://api.turso.tech/v1/organizations/remtbkv/databases/lb-u-abcdefghijkl", body: null },
      { method: "POST", url: "https://api.turso.tech/v1/organizations/remtbkv/databases", body: { name: "lb-u-abcdefghijkl", group: "default" } },
    ]);
    calls.length = 0;
    await ensureUserDatabase("lb-u-abcdefghijkl");
    expect(calls.map((c) => c.method)).toEqual(["GET"]);
    await expect(ensureUserDatabase("lazyboy")).rejects.toThrow(/only a friend's/);
    await expect(ensureUserDatabase("lazyboy-app")).rejects.toThrow(/only a friend's/);
    vi.unstubAllGlobals();
  });

  it("a create Turso refuses throws, so the approval answers 500 and resumes later", async () => {
    vi.stubEnv("TURSO_PLATFORM_TOKEN", "platform-test-token");
    const answers = [404, 400];
    vi.stubGlobal("fetch", async () => new Response("{}", { status: answers.shift() ?? 500 }));
    const { ensureUserDatabase } = await import("@/lib/turso-platform");
    await expect(ensureUserDatabase("lb-u-abcdefghijkl")).rejects.toThrow(/create lb-u-abcdefghijkl answered 400/);
    vi.unstubAllGlobals();
  });
});
