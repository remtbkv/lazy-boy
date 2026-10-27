// The deletion job's runtime entry points, each building its own deps (deletion-runtime.ts):
// deleteAccount, which Disconnect and the daily retry call, and withdrawExpiredInvite, the 14-day
// expiry's (PLAN.md §12.1, §12.3, §12.5). Lane 0520: they met a failing Turso only where the list
// failed, so a catch at this level on one database's look up or DELETE went unseen, and the job
// finished with a friend's database left, which nothing reaches again. Here Turso's Platform API
// answers the list and fails one look up or one DELETE of a friend restored onto lb-u-<uid>-r1,
// the stripped original left: each run waits, keeping the row and the database, and the next run,
// Turso answering, finishes. The Mac's entry points (user.mjs --remove, invite.mjs --revoke) are
// tested the same way in invite-user-scripts.test.ts.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createClient } from "@libsql/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getAppMeta } from "@/lib/app-db";
import { LEASE_WINDOW_MS } from "@/lib/deletion";
import { deleteAccount, withdrawExpiredInvite } from "@/lib/deletion-runtime";
import { freshAppDb, seedApprovedInvite, seedUser } from "./harness";

// Turso's databases by name, each a local file; a database's Hostname is its name, and the owner
// read's client on https://<Hostname> opens that file.
const files = vi.hoisted(() => new Map<string, string>());
vi.mock("@libsql/client", async (orig) => {
  const real = await orig<typeof import("@libsql/client")>();
  return {
    ...real,
    createClient: (cfg: Parameters<typeof real.createClient>[0]) => {
      if (!cfg.url.startsWith("https://")) return real.createClient(cfg);
      const file = files.get(cfg.url.slice("https://".length));
      if (!file) throw new Error(`no database at ${cfg.url}`);
      return real.createClient({ url: `file:${file}`, intMode: "number" });
    },
  };
});

const B = "bbbbbbbbbbbb"; // a friend restored onto lb-u-B-r1, who disconnects
const D = "dddddddddddd"; // an unclaimed invite restored the same, which expires
const ORG = "https://api.turso.tech/v1/organizations/remtbkv";
let db: ReturnType<typeof freshAppDb>;
let dir: string;
let failing: Map<string, () => Response>; // "GET <name>" or "DELETE <name>": Turso's answer instead
const q = async (sql: string, args: Record<string, string | number> = {}) => (await db.raw().execute({ sql, args })).rows;
const left = (uid: string) => [...files.keys()].filter((n) => n.includes(uid)).sort();

async function turso(url: string | URL, init: RequestInit = {}): Promise<Response> {
  const p = String(url).replace(ORG, "");
  const method = init.method ?? "GET";
  if (method === "GET" && p === "/databases") return Response.json({ databases: [...files.keys()].map((Name) => ({ Name })) });
  const name = decodeURIComponent(/^\/databases\/([^/?]+)$/.exec(p)?.[1] ?? "");
  const fail = failing.get(`${method} ${name}`);
  if (fail) return fail();
  if (!files.has(name)) return Response.json({ error: "not found" }, { status: 404 });
  if (method === "GET") return Response.json({ database: { Name: name, Hostname: name } });
  if (method === "DELETE") {
    rmSync(files.get(name)!, { force: true });
    files.delete(name);
    return Response.json({ database: name });
  }
  return Response.json({ error: "unscripted" }, { status: 500 });
}

async function userDb(name: string, owner: string | null): Promise<void> {
  const file = path.join(dir, `${name}.db`);
  const c = createClient({ url: `file:${file}` });
  await c.execute("CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT)");
  if (owner !== null) await c.execute({ sql: "INSERT INTO meta VALUES ('owner_uid', ?)", args: [owner] });
  c.close();
  files.set(name, file);
}

// §12.5: the copy under lb-u-<uid>-r1 holds the owner_uid, the original's is deleted, db_name moved.
async function restored(uid: string): Promise<void> {
  await userDb(`lb-u-${uid}`, null);
  await userDb(`lb-u-${uid}-r1`, uid);
  await q("UPDATE users SET db_name = :n WHERE uid = :u", { n: `lb-u-${uid}-r1`, u: uid });
}

const page502 = () => new Response("bad gateway", { status: 502 });
const page503 = () => new Response("<html><body><h1>503 Service Temporarily Unavailable</h1></body></html>", { status: 503 });
const json429 = () => Response.json({ error: "rate limited" }, { status: 429 });

beforeEach(async () => {
  db = freshAppDb();
  dir = mkdtempSync(path.join(tmpdir(), "lazyboy-entry-"));
  files.clear();
  failing = new Map();
  vi.stubEnv("TURSO_PLATFORM_TOKEN", "platform-test");
  vi.stubEnv("TURSO_ORG", "remtbkv");
  vi.stubGlobal("fetch", turso);
  vi.spyOn(console, "error").mockImplementation(() => {});
  await getAppMeta("schema_version");
  await seedUser(db.raw(), { uid: B, status: "active" });
  await restored(B);
  await q("INSERT INTO requests (id, email, name, status, created_at, status_at, terms_version) VALUES ('rrrrrrrrrrrd', 'd@example.com', 'n', 'pending', 0, 0, 't')");
  await seedApprovedInvite(db.raw(), { rid: "rrrrrrrrrrrd", uid: D, invitedAt: 0 });
  await restored(D);
});
afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("deleteAccount (Disconnect, the daily retry) over a Turso that answers the list", () => {
  const row = async () => (await q("SELECT status, db_name FROM users WHERE uid = :u", { u: B }))[0];

  it("changes nothing but one deletion-stalled event when the original's look up answers 502; the next run starts", async () => {
    failing.set(`GET lb-u-${B}`, page502);
    expect(await deleteAccount(B)).toEqual({ kind: "pending", step: "check" });
    expect(await row()).toEqual({ status: "active", db_name: `lb-u-${B}-r1` });
    expect(left(B)).toEqual([`lb-u-${B}`, `lb-u-${B}-r1`]);
    expect(await q("SELECT uid, code FROM events")).toEqual([{ uid: B, code: "deletion-stalled" }]);
    failing.clear();
    expect(await deleteAccount(B)).toEqual({ kind: "pending", step: "window" });
    expect(left(B)).toEqual([]);
  });

  const deletes: [string, string, () => Response, string[]][] = [
    ["the original's DELETE answers a 503 page", `lb-u-${B}`, page503, [`lb-u-${B}`]],
    ["the restored copy's DELETE answers 429", `lb-u-${B}-r1`, json429, [`lb-u-${B}`, `lb-u-${B}-r1`]],
  ];
  for (const [what, name, answer, kept] of deletes) {
    it(`waits at step 2, keeping the database, when ${what}; the next run finishes`, async () => {
      failing.set(`DELETE ${name}`, answer);
      expect(await deleteAccount(B)).toEqual({ kind: "pending", step: "destroy" });
      expect(await row()).toEqual({ status: "deleting", db_name: `lb-u-${B}-r1` });
      expect(left(B)).toEqual(kept);
      expect(await deleteAccount(B)).toEqual({ kind: "pending", step: "destroy" });
      expect(left(B)).toEqual(kept);
      failing.clear();
      await q("UPDATE users SET status_at = status_at - :w WHERE uid = :u", { w: LEASE_WINDOW_MS, u: B });
      expect(await deleteAccount(B)).toEqual({ kind: "done" });
      expect(await row()).toEqual({ status: "deleted", db_name: `deleted:${B}` });
      expect(left(B)).toEqual([]);
    });
  }
});

describe("withdrawExpiredInvite (the 14-day expiry) over a Turso that answers the list", () => {
  const rows = async () => [
    ...(await q("SELECT status, db_name FROM users WHERE uid = :u", { u: D })),
    ...(await q("SELECT status FROM requests WHERE id = 'rrrrrrrrrrrd'")),
  ];
  const failures: [string, string, () => Response, string[]][] = [
    ["the original's look up answers 502", `GET lb-u-${D}`, page502, [`lb-u-${D}`, `lb-u-${D}-r1`]],
    ["the original's DELETE answers a 503 page", `DELETE lb-u-${D}`, page503, [`lb-u-${D}`]],
  ];
  for (const [what, call, answer, kept] of failures) {
    it(`waits, keeping its row, request and database, when ${what}; the next run withdraws it`, async () => {
      failing.set(call, answer);
      expect(await withdrawExpiredInvite(D)).toEqual({ kind: "pending", step: "destroy" });
      expect(await rows()).toEqual([{ status: "invited", db_name: `lb-u-${D}-r1` }, { status: "approved" }]);
      expect(left(D)).toEqual(kept);
      failing.clear();
      expect(await withdrawExpiredInvite(D)).toEqual({ kind: "done" });
      expect(await rows()).toEqual([]);
      expect(left(D)).toEqual([]);
    });
  }
});
