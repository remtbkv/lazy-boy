// The deletion job's runtime entry points, each building its own deps (deletion-runtime.ts):
// deleteAccount, which Disconnect and the daily retry call, and withdrawExpiredInvite, the 14-day
// expiry's (PLAN.md §12.1, §12.3, §12.5). Lane 0520: they met a failing Turso only where the list
// failed, so a catch at this level on one database's look up or DELETE went unseen, and the job
// finished with a friend's database left, which nothing reaches again. Lane 0522: they then failed
// one name and one answer per call, so such a catch keyed on a restore's name or on the answer went
// unseen. Here Turso's Platform API answers the list and fails each look up and each DELETE of a
// friend restored onto lb-u-<uid>-r1, the stripped original left, each of a few ways (harness.ts
// failingLookUpsAndDeletes): each run waits, keeping the row and the database, and the next run,
// Turso answering, finishes. The Mac's entry points (user.mjs --remove, invite.mjs --revoke) are
// tested the same way in invite-user-scripts.test.ts.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createClient } from "@libsql/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { disconnect, DISCONNECT_WORD } from "@/lib/account";
import { getAppMeta } from "@/lib/app-db";
import { phase4aChores } from "@/lib/daily-4a";
import { LEASE_WINDOW_MS } from "@/lib/deletion";
import { deleteAccount, withdrawExpiredInvite } from "@/lib/deletion-runtime";
import { mintUid } from "@/lib/identity";
import { failingLookUpsAndDeletes, freshAppDb, listsAfterACopysDeleteFailed, listsAfterAStoppedRun, listsWithoutTheUid, seedApprovedInvite, seedUser } from "./harness";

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
let failing: Map<string, () => Response>; // "GET <name>", "DELETE <name>" or "GET /databases": Turso's answer instead
const q = async (sql: string, args: Record<string, string | number> = {}) => (await db.raw().execute({ sql, args })).rows;
const left = (uid: string) => [...files.keys()].filter((n) => n.includes(uid)).sort();

async function turso(url: string | URL, init: RequestInit = {}): Promise<Response> {
  const p = String(url).replace(ORG, "");
  const method = init.method ?? "GET";
  if (method === "GET" && p === "/databases") return failing.get("GET /databases")?.() ?? Response.json({ databases: [...files.keys()].map((Name) => ({ Name })) });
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

// §12.5 again, from -r1: the copy under lb-u-<uid>-r2 holds the owner_uid, -r1's is deleted, db_name moved.
async function restoredAgain(uid: string): Promise<void> {
  const c = createClient({ url: `file:${files.get(`lb-u-${uid}-r1`)}` });
  await c.execute("DELETE FROM meta WHERE key = 'owner_uid'");
  c.close();
  await userDb(`lb-u-${uid}-r2`, uid);
  await q("UPDATE users SET db_name = :n WHERE uid = :u", { n: `lb-u-${uid}-r2`, u: uid });
}

const page503 = () => new Response("<html><body><h1>503 Service Temporarily Unavailable</h1></body></html>", { status: 503 });
const rowOf = async (uid: string) => (await q("SELECT status, db_name FROM users WHERE uid = :u", { u: uid }))[0] ?? null;
const requestD = async () => (await q("SELECT status FROM requests WHERE id = 'rrrrrrrrrrrd'"))[0] ?? null;
const pastTheWindow = (uid: string) => q("UPDATE users SET status_at = status_at - :w WHERE uid = :u", { w: LEASE_WINDOW_MS, u: uid });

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
  const finish = async () => {
    await q("UPDATE users SET status_at = status_at - :w WHERE uid = :u", { w: LEASE_WINDOW_MS, u: B });
    expect(await deleteAccount(B)).toEqual({ kind: "done" });
    expect(await row()).toEqual({ status: "deleted", db_name: `deleted:${B}` });
    expect(left(B)).toEqual([]);
  };

  for (const { call, what, answer, kept } of failingLookUpsAndDeletes(B)) {
    if (call.startsWith("GET ")) {
      it(`changes nothing but one deletion-stalled event when ${call} answers ${what}; the next run finishes`, async () => {
        failing.set(call, answer);
        expect(await deleteAccount(B)).toEqual({ kind: "pending", step: "check" });
        expect(await row()).toEqual({ status: "active", db_name: `lb-u-${B}-r1` });
        expect(left(B)).toEqual(kept);
        expect(await q("SELECT uid, code FROM events")).toEqual([{ uid: B, code: "deletion-stalled" }]);
        failing.clear();
        expect(await deleteAccount(B)).toEqual({ kind: "pending", step: "window" });
        expect(left(B)).toEqual([]);
        await finish();
      });
    } else {
      it(`waits at step 2, keeping the database, when ${call} answers ${what}; the next run finishes`, async () => {
        failing.set(call, answer);
        expect(await deleteAccount(B)).toEqual({ kind: "pending", step: "destroy" });
        expect(await row()).toEqual({ status: "deleting", db_name: `lb-u-${B}-r1` });
        expect(left(B)).toEqual(kept);
        expect(await deleteAccount(B)).toEqual({ kind: "pending", step: "destroy" });
        expect(left(B)).toEqual(kept);
        failing.clear();
        await finish();
      });
    }
  }
});

describe("withdrawExpiredInvite (the 14-day expiry) over a Turso that answers the list", () => {
  const rows = async () => [
    ...(await q("SELECT status, db_name FROM users WHERE uid = :u", { u: D })),
    ...(await q("SELECT status FROM requests WHERE id = 'rrrrrrrrrrrd'")),
  ];
  for (const { call, what, answer, kept } of failingLookUpsAndDeletes(D)) {
    it(`waits, keeping its row, request and database, when ${call} answers ${what}; the next run withdraws it`, async () => {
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

describe("Disconnect's own run (account.ts disconnect, its default run)", () => {
  // Lane 0528's note J15: no test ran disconnect() over its default run, so deps built there whose
  // look up of the original read a failure as no database went unseen: the run destroyed the row's
  // -r1 and left the original, and the person was told the account was closed.
  it("changes nothing but one deletion-stalled event when the original's look up answers a 503 page", async () => {
    failing.set(`GET lb-u-${B}`, page503);
    const now = Date.now();
    const o = await disconnect({ uid: mintUid(B), admin: false }, { typed: DISCONNECT_WORD, authTime: Math.floor(now / 1000) - 60, nowMs: now });
    expect(o).toEqual({ ok: true, outcome: { kind: "pending", step: "check" } });
    expect(await rowOf(B)).toEqual({ status: "active", db_name: `lb-u-${B}-r1` });
    expect(left(B)).toEqual([`lb-u-${B}`, `lb-u-${B}-r1`]);
    expect(await q("SELECT uid, code FROM events")).toEqual([{ uid: B, code: "deletion-stalled" }]);
  });
});

describe("the daily chores over their own runtime deps (daily-4a.ts phase4aChores())", () => {
  // Lane 0522 (Y15, Y16): the chores pass deleteAccount and withdrawExpiredInvite by reference, and no
  // test ran them over a failing Turso, so deps built there with a destroy that swallowed a failure
  // went unseen, and the chores reported done with the original left.
  it("the retry and the expiry wait while each original's DELETE answers a 503 page, keeping it; the next run finishes both", async () => {
    await q("UPDATE users SET status = 'deleting', status_at = 0 WHERE uid = :u", { u: B });
    const page503 = () => new Response("<html><body><h1>503 Service Temporarily Unavailable</h1></body></html>", { status: 503 });
    failing.set(`DELETE lb-u-${B}`, page503);
    failing.set(`DELETE lb-u-${D}`, page503);
    const deletions = () => phase4aChores().find(([name]) => name === "deletions")![1]();
    const rows = () => q("SELECT uid, status FROM users WHERE uid IN (:b, :d) ORDER BY uid", { b: B, d: D });
    expect(await deletions()).toBe("retried pending:destroy; day4 none; invites pending:destroy");
    expect(await rows()).toEqual([
      { uid: B, status: "deleting" },
      { uid: D, status: "invited" },
    ]);
    expect([...left(B), ...left(D)]).toEqual([`lb-u-${B}`, `lb-u-${D}`]);
    failing.clear();
    expect(await deletions()).toBe("retried done; day4 none; invites done");
    expect(await rows()).toEqual([{ uid: B, status: "deleted" }]);
    expect([...left(B), ...left(D)]).toEqual([]);
  });
});

describe("deleteAccount and withdrawExpiredInvite under a list Turso answers with a 200 naming none of the uid's databases", () => {
  // Lane 0522: the job looks the row's own lb-u-<uid>-r1 up by name and finds the others only in the
  // list, so a list naming nothing hid the stripped original, and the job finished with it left.
  for (const [what, answer] of listsWithoutTheUid(() => [...files.keys()], B)) {
    it(`deleteAccount changes nothing but one deletion-stalled event when the list answers ${what}; the next run finishes`, async () => {
      failing.set("GET /databases", answer);
      expect(await deleteAccount(B)).toEqual({ kind: "pending", step: "check" });
      expect(await q("SELECT status, db_name FROM users WHERE uid = :u", { u: B })).toEqual([{ status: "active", db_name: `lb-u-${B}-r1` }]);
      expect(left(B)).toEqual([`lb-u-${B}`, `lb-u-${B}-r1`]);
      expect(await q("SELECT uid, code FROM events")).toEqual([{ uid: B, code: "deletion-stalled" }]);
      failing.clear();
      expect(await deleteAccount(B)).toEqual({ kind: "pending", step: "window" });
      expect(left(B)).toEqual([]);
    });
  }

  for (const [what, answer] of listsWithoutTheUid(() => [...files.keys()], D)) {
    it(`withdrawExpiredInvite waits, keeping its row, request and databases, when the list answers ${what}; the next run withdraws it`, async () => {
      failing.set("GET /databases", answer);
      expect(await withdrawExpiredInvite(D)).toEqual({ kind: "pending", step: "destroy" });
      expect(await q("SELECT status FROM users WHERE uid = :u", { u: D })).toEqual([{ status: "invited" }]);
      expect(await q("SELECT status FROM requests WHERE id = 'rrrrrrrrrrrd'")).toEqual([{ status: "approved" }]);
      expect(left(D)).toEqual([`lb-u-${D}`, `lb-u-${D}-r1`]);
      failing.clear();
      expect(await withdrawExpiredInvite(D)).toEqual({ kind: "done" });
      expect(left(D)).toEqual([]);
    });
  }

  // Lane 0524 (N5): a list naming the row's own -r1 but not the original was believed.
  const withoutTheOriginals = () => Response.json({ databases: [...files.keys()].filter((n) => n !== `lb-u-${B}` && n !== `lb-u-${D}`).map((Name) => ({ Name })) });
  it("deleteAccount changes nothing but one deletion-stalled event when the list names the row's own -r1 and leaves out the original; the next run finishes", async () => {
    failing.set("GET /databases", withoutTheOriginals);
    expect(await deleteAccount(B)).toEqual({ kind: "pending", step: "check" });
    expect(await q("SELECT status, db_name FROM users WHERE uid = :u", { u: B })).toEqual([{ status: "active", db_name: `lb-u-${B}-r1` }]);
    expect(left(B)).toEqual([`lb-u-${B}`, `lb-u-${B}-r1`]);
    expect(await q("SELECT uid, code FROM events")).toEqual([{ uid: B, code: "deletion-stalled" }]);
    failing.clear();
    expect(await deleteAccount(B)).toEqual({ kind: "pending", step: "window" });
    expect(left(B)).toEqual([]);
  });

  it("withdrawExpiredInvite waits, keeping its row, request and databases, when the list names the row's own -r1 and leaves out the original; the next run withdraws it", async () => {
    failing.set("GET /databases", withoutTheOriginals);
    expect(await withdrawExpiredInvite(D)).toEqual({ kind: "pending", step: "destroy" });
    expect(await q("SELECT status FROM requests WHERE id = 'rrrrrrrrrrrd'")).toEqual([{ status: "approved" }]);
    expect(left(D)).toEqual([`lb-u-${D}`, `lb-u-${D}-r1`]);
    failing.clear();
    expect(await withdrawExpiredInvite(D)).toEqual({ kind: "done" });
    expect(left(D)).toEqual([]);
  });
});

describe("deleteAccount, withdrawExpiredInvite and the daily chores after a stopped run destroyed the row's -r1 and left the original", () => {
  // Lane 0524: step 2 destroys the row's own database first, and only that one was looked up by
  // name. So once one DELETE of the original had failed, the row named a gone -r1, the original was
  // found only in the list, and a list without it was believed: the job finished with the original
  // left. No test ran a list in that state, so a list failure swallowed into [] here went unseen too.
  // The original is now looked up by name whatever the list says. One DELETE of each original fails,
  // then the list answers each way (harness.ts listsAfterAStoppedRun): each run waits, keeping the
  // row and the original, and the next, Turso answering, finishes.
  for (const { what, answer } of listsAfterAStoppedRun(() => [...files.keys()], B)) {
    it(`deleteAccount waits, keeping the row and the original, when the list then answers ${what}; the next run finishes`, async () => {
      failing.set(`DELETE lb-u-${B}`, page503);
      expect(await deleteAccount(B)).toEqual({ kind: "pending", step: "destroy" });
      expect(left(B)).toEqual([`lb-u-${B}`]);
      failing.clear();
      failing.set("GET /databases", answer);
      expect(await deleteAccount(B)).toEqual({ kind: "pending", step: "destroy" });
      await pastTheWindow(B);
      expect(await deleteAccount(B)).toEqual({ kind: "pending", step: "destroy" });
      expect(await rowOf(B)).toEqual({ status: "deleting", db_name: `lb-u-${B}-r1` });
      expect(left(B)).toEqual([`lb-u-${B}`]);
      failing.clear();
      expect(await deleteAccount(B)).toEqual({ kind: "done" });
      expect(await rowOf(B)).toEqual({ status: "deleted", db_name: `deleted:${B}` });
      expect(left(B)).toEqual([]);
    });
  }

  for (const { what, answer } of listsAfterAStoppedRun(() => [...files.keys()], D)) {
    it(`withdrawExpiredInvite waits, keeping its row, request and original, when the list then answers ${what}; the next run withdraws it`, async () => {
      failing.set(`DELETE lb-u-${D}`, page503);
      expect(await withdrawExpiredInvite(D)).toEqual({ kind: "pending", step: "destroy" });
      expect(left(D)).toEqual([`lb-u-${D}`]);
      failing.clear();
      failing.set("GET /databases", answer);
      expect(await withdrawExpiredInvite(D)).toEqual({ kind: "pending", step: "destroy" });
      expect(await rowOf(D)).toEqual({ status: "invited", db_name: `lb-u-${D}-r1` });
      expect(await requestD()).toEqual({ status: "approved" });
      expect(left(D)).toEqual([`lb-u-${D}`]);
      failing.clear();
      expect(await withdrawExpiredInvite(D)).toEqual({ kind: "done" });
      expect([await rowOf(D), await requestD()]).toEqual([null, null]);
      expect(left(D)).toEqual([]);
    });
  }

  for (const { what, answer } of listsAfterAStoppedRun(() => [...files.keys()], B, D)) {
    it(`phase4aChores()'s retry and expiry wait, keeping each row and original, when the list then answers ${what}; the next run finishes both`, async () => {
      await q("UPDATE users SET status = 'deleting', status_at = 0 WHERE uid = :u", { u: B });
      failing.set(`DELETE lb-u-${B}`, page503);
      failing.set(`DELETE lb-u-${D}`, page503);
      const deletions = () => phase4aChores().find(([name]) => name === "deletions")![1]();
      expect(await deletions()).toBe("retried pending:destroy; day4 none; invites pending:destroy");
      expect([...left(B), ...left(D)]).toEqual([`lb-u-${B}`, `lb-u-${D}`]);
      failing.clear();
      failing.set("GET /databases", answer);
      expect(await deletions()).toBe("retried pending:destroy; day4 none; invites pending:destroy");
      expect([await rowOf(B), await rowOf(D)]).toEqual([
        { status: "deleting", db_name: `lb-u-${B}-r1` },
        { status: "invited", db_name: `lb-u-${D}-r1` },
      ]);
      expect([...left(B), ...left(D)]).toEqual([`lb-u-${B}`, `lb-u-${D}`]);
      failing.clear();
      expect(await deletions()).toBe("retried done; day4 none; invites done");
      expect([await rowOf(B), await rowOf(D)]).toEqual([{ status: "deleted", db_name: `deleted:${B}` }, null]);
      expect([...left(B), ...left(D)]).toEqual([]);
    });
  }
});

// A list Turso answers with a 200 naming every database it holds but the uid's first restore's -r1,
// which the job believes (PLAN §12.3 step 2), and a DELETE that Turso carries out and then answers
// with a 503 page.
const withoutTheCopy = (...uids: string[]) => () =>
  Response.json({ databases: [...files.keys()].filter((n) => !uids.some((uid) => n === `lb-u-${uid}-r1`)).map((Name) => ({ Name })) });
const goneThen503 = (name: string) => () => {
  rmSync(files.get(name)!, { force: true });
  files.delete(name);
  return page503();
};

describe("deleteAccount and withdrawExpiredInvite after a run of a friend restored twice believed a list without the first restore's -r1", () => {
  // Lane 0524 (K1, K2, K12): the row's own database and the original are looked up by name, so a
  // list failure swallowed into [] waits while either is there, as the failure would. Lane 0528:
  // step 2 destroys a copy only the list finds (here the first restore's -r1) before those two, so
  // no stopped run leaves -r1 without them. A run that believed a list leaving -r1 out does: it
  // destroys the row's -r2 and the original, and a deletion then waits out the lease window, so its
  // next run (Disconnect's after() retry, the daily one) lists again. A withdrawal has no window; it
  // is left there when Turso also answered the original's DELETE with a 503 page after carrying it
  // out. A failed list must still wait there, keeping -r1, and the list then finds it.
  for (const { what, answer } of listsAfterAStoppedRun(() => [...files.keys()], B).filter((l) => l.fails)) {
    it(`deleteAccount waits, keeping the row and -r1, when the next run's list answers ${what}; the run after finds -r1 and finishes`, async () => {
      await restoredAgain(B);
      failing.set("GET /databases", withoutTheCopy(B));
      expect(await deleteAccount(B)).toEqual({ kind: "pending", step: "window" });
      expect(left(B)).toEqual([`lb-u-${B}-r1`]);
      failing.clear();
      failing.set("GET /databases", answer);
      await pastTheWindow(B);
      expect(await deleteAccount(B)).toEqual({ kind: "pending", step: "destroy" });
      expect(await rowOf(B)).toEqual({ status: "deleting", db_name: `lb-u-${B}-r2` });
      expect(left(B)).toEqual([`lb-u-${B}-r1`]);
      failing.clear();
      expect(await deleteAccount(B)).toEqual({ kind: "done" });
      expect(await rowOf(B)).toEqual({ status: "deleted", db_name: `deleted:${B}` });
      expect(left(B)).toEqual([]);
    });
  }

  for (const { what, answer } of listsAfterAStoppedRun(() => [...files.keys()], D).filter((l) => l.fails)) {
    it(`withdrawExpiredInvite waits, keeping its row, request and -r1, when the original's DELETE was carried out but answered a 503 page and the list then answers ${what}; the next run finds -r1 and withdraws it`, async () => {
      await restoredAgain(D);
      failing.set("GET /databases", withoutTheCopy(D));
      failing.set(`DELETE lb-u-${D}`, goneThen503(`lb-u-${D}`));
      expect(await withdrawExpiredInvite(D)).toEqual({ kind: "pending", step: "destroy" });
      expect(left(D)).toEqual([`lb-u-${D}-r1`]);
      failing.clear();
      failing.set("GET /databases", answer);
      expect(await withdrawExpiredInvite(D)).toEqual({ kind: "pending", step: "destroy" });
      expect(await rowOf(D)).toEqual({ status: "invited", db_name: `lb-u-${D}-r2` });
      expect(await requestD()).toEqual({ status: "approved" });
      expect(left(D)).toEqual([`lb-u-${D}-r1`]);
      failing.clear();
      expect(await withdrawExpiredInvite(D)).toEqual({ kind: "done" });
      expect([await rowOf(D), await requestD()]).toEqual([null, null]);
      expect(left(D)).toEqual([]);
    });
  }
});

describe("the daily chores' own wiring after a stopped run (daily-4a.ts phase4aChores())", () => {
  // Lane 0524's notes (K5, K6, K14, K15): deps built in daily-4a.ts with a list or a look up that
  // swallowed a failure went unseen, since the chores' cases failed only DELETEs or a list that a
  // swallowed [] answers the same. B deleting and D expired, each in a stopped run's state.
  const deletions = () => phase4aChores().find(([name]) => name === "deletions")![1]();
  const rows = async () => [await rowOf(B), await rowOf(D)];
  const finishBoth = async () => {
    failing.clear();
    expect(await deletions()).toBe("retried done; day4 none; invites done");
    expect(await rows()).toEqual([{ status: "deleted", db_name: `deleted:${B}` }, null]);
    expect([...left(B), ...left(D)]).toEqual([]);
  };
  beforeEach(() => q("UPDATE users SET status = 'deleting', status_at = 0 WHERE uid = :u", { u: B }));

  it("each restored twice, a list without each -r1 believed and each original's DELETE carried out but answered a 503 page, then the list a 503 page: the retry and the expiry wait, keeping each -r1; the next run finishes both", async () => {
    await restoredAgain(B);
    await restoredAgain(D);
    failing.set("GET /databases", withoutTheCopy(B, D));
    failing.set(`DELETE lb-u-${B}`, goneThen503(`lb-u-${B}`));
    failing.set(`DELETE lb-u-${D}`, goneThen503(`lb-u-${D}`));
    expect(await deletions()).toBe("retried pending:destroy; day4 none; invites pending:destroy");
    expect([...left(B), ...left(D)]).toEqual([`lb-u-${B}-r1`, `lb-u-${D}-r1`]);
    failing.clear();
    failing.set("GET /databases", page503);
    expect(await deletions()).toBe("retried pending:destroy; day4 none; invites pending:destroy");
    expect(await rows()).toEqual([
      { status: "deleting", db_name: `lb-u-${B}-r2` },
      { status: "invited", db_name: `lb-u-${D}-r2` },
    ]);
    expect([...left(B), ...left(D)]).toEqual([`lb-u-${B}-r1`, `lb-u-${D}-r1`]);
    await finishBoth();
  });

  it("each original's DELETE failed once, then each original's look up a 503 page: the retry and the expiry wait, keeping each original; the next run finishes both", async () => {
    failing.set(`DELETE lb-u-${B}`, page503);
    failing.set(`DELETE lb-u-${D}`, page503);
    expect(await deletions()).toBe("retried pending:destroy; day4 none; invites pending:destroy");
    failing.clear();
    failing.set(`GET lb-u-${B}`, page503);
    failing.set(`GET lb-u-${D}`, page503);
    expect(await deletions()).toBe("retried pending:destroy; day4 none; invites pending:destroy");
    expect(await rows()).toEqual([
      { status: "deleting", db_name: `lb-u-${B}-r1` },
      { status: "invited", db_name: `lb-u-${D}-r1` },
    ]);
    expect([...left(B), ...left(D)]).toEqual([`lb-u-${B}`, `lb-u-${D}`]);
    await finishBoth();
  });
});

describe("deleteAccount, withdrawExpiredInvite and the daily chores after a run failed on the DELETE of a copy only the list finds", () => {
  // Lane 0528: the job looks up only the row's own database and the original by name, and step 2
  // destroyed those two first. So a run that failed on the DELETE of another copy of the uid's left
  // that copy with neither, and a 200 list without it, [] included, was believed: the job finished
  // with a friend's database left. Step 2 now destroys such copies first, so that run leaves every
  // database, and the next run waits on a list that leaves out one looked up by name. Three states
  // hold such a copy: a friend restored twice (the first restore's stripped -r1), a §12.5 restore in
  // flight on a friend never restored (-r1 made, db_name not yet moved), and one in flight on a friend
  // restored once (-r2). With the row on the original, a list naming only the original is believed
  // and the copy left (PLAN §12.3 step 2: the first run's case), so that state skips that list.
  const setOwner = async (name: string, owner: string) => {
    const c = createClient({ url: `file:${files.get(name)}` });
    await c.execute({ sql: "INSERT OR REPLACE INTO meta VALUES ('owner_uid', ?)", args: [owner] });
    c.close();
  };
  const STATES: { state: string; build: (uid: string) => Promise<void>; copy: string; row: string; rowAlone: boolean }[] = [
    { state: "restored twice", build: restoredAgain, copy: "-r1", row: "-r2", rowAlone: true },
    {
      state: "with a restore in flight on the original",
      build: async (uid) => {
        await setOwner(`lb-u-${uid}`, uid);
        await q("UPDATE users SET db_name = :n WHERE uid = :u", { n: `lb-u-${uid}`, u: uid });
      },
      copy: "-r1",
      row: "",
      rowAlone: false,
    },
    { state: "restored once with a second restore in flight", build: (uid) => userDb(`lb-u-${uid}-r2`, uid), copy: "-r2", row: "-r1", rowAlone: true },
  ];
  const lists = (s: (typeof STATES)[number], ...uids: string[]) =>
    listsAfterACopysDeleteFailed(() => [...files.keys()], Object.fromEntries(uids.map((uid) => [uid, `lb-u-${uid}${s.row}`]))).filter(
      (l) => s.rowAlone || l.what !== "the row's own database alone",
    );

  for (const s of STATES) {
    for (const { what, answer } of lists(s, B)) {
      it(`deleteAccount of a friend ${s.state} waits, keeping every database, when the copy's DELETE failed once and the list then answers ${what}; the next run finishes`, async () => {
        await s.build(B);
        const all = left(B);
        failing.set(`DELETE lb-u-${B}${s.copy}`, page503);
        expect(await deleteAccount(B)).toEqual({ kind: "pending", step: "destroy" });
        failing.clear();
        failing.set("GET /databases", answer);
        await pastTheWindow(B);
        expect(await deleteAccount(B)).toEqual({ kind: "pending", step: "destroy" });
        expect(await rowOf(B)).toEqual({ status: "deleting", db_name: `lb-u-${B}${s.row}` });
        expect(left(B)).toEqual(all);
        failing.clear();
        expect(await deleteAccount(B)).toEqual({ kind: "done" });
        expect(await rowOf(B)).toEqual({ status: "deleted", db_name: `deleted:${B}` });
        expect(left(B)).toEqual([]);
      });
    }

    for (const { what, answer } of lists(s, D)) {
      it(`withdrawExpiredInvite of an invite ${s.state} waits, keeping its row, request and every database, when the copy's DELETE failed once and the list then answers ${what}; the next run withdraws it`, async () => {
        await s.build(D);
        const all = left(D);
        failing.set(`DELETE lb-u-${D}${s.copy}`, page503);
        expect(await withdrawExpiredInvite(D)).toEqual({ kind: "pending", step: "destroy" });
        failing.clear();
        failing.set("GET /databases", answer);
        expect(await withdrawExpiredInvite(D)).toEqual({ kind: "pending", step: "destroy" });
        expect(await rowOf(D)).toEqual({ status: "invited", db_name: `lb-u-${D}${s.row}` });
        expect(await requestD()).toEqual({ status: "approved" });
        expect(left(D)).toEqual(all);
        failing.clear();
        expect(await withdrawExpiredInvite(D)).toEqual({ kind: "done" });
        expect([await rowOf(D), await requestD()]).toEqual([null, null]);
        expect(left(D)).toEqual([]);
      });
    }

    for (const { what, answer } of lists(s, B, D)) {
      it(`phase4aChores()'s retry and expiry, each ${s.state}, wait, keeping each row and every database, when each copy's DELETE failed once and the list then answers ${what}; the next run finishes both`, async () => {
        await q("UPDATE users SET status = 'deleting', status_at = 0 WHERE uid = :u", { u: B });
        await s.build(B);
        await s.build(D);
        const all = [...left(B), ...left(D)];
        failing.set(`DELETE lb-u-${B}${s.copy}`, page503);
        failing.set(`DELETE lb-u-${D}${s.copy}`, page503);
        const deletions = () => phase4aChores().find(([name]) => name === "deletions")![1]();
        expect(await deletions()).toBe("retried pending:destroy; day4 none; invites pending:destroy");
        failing.clear();
        failing.set("GET /databases", answer);
        expect(await deletions()).toBe("retried pending:destroy; day4 none; invites pending:destroy");
        expect([await rowOf(B), await rowOf(D)]).toEqual([
          { status: "deleting", db_name: `lb-u-${B}${s.row}` },
          { status: "invited", db_name: `lb-u-${D}${s.row}` },
        ]);
        expect([...left(B), ...left(D)]).toEqual(all);
        failing.clear();
        expect(await deletions()).toBe("retried done; day4 none; invites done");
        expect([await rowOf(B), await rowOf(D)]).toEqual([{ status: "deleted", db_name: `deleted:${B}` }, null]);
        expect([...left(B), ...left(D)]).toEqual([]);
      });
    }
  }
});
