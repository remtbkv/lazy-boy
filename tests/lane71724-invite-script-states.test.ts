// Lane 71724: scripts/invite.mjs --list, --approve and --revoke against an app database in each state an invite
// passes through (PLAN.md §12.1; the script's header): a pending request, a provisioning crash at each point
// (before the database exists, after it exists but before its schema and owner key, after both but before the
// final batch), an approved unclaimed invite, an active (claimed) user, and a deleted one. Also 71604-1 (lane
// 71604's red test on review/71604-port 5d29812a): re-approve on a friend database at schema 1, here at
// origin/main 2bc26885. Each `it` is one check; a red one is a finding (REPORT.md in the lane folder).
//
// Harness: tests/lane71724-script-deps.ts (the scripted Turso Platform API and local files of
// tests/isolation/invite-user-scripts.test.ts). The rows are made up here; no friend's row is read.
import { randomBytes } from "node:crypto";
import { createClient } from "@libsql/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createJoinRequest } from "@/lib/app-db";
import { resolveSignIn } from "@/lib/identity-read";
import { appTokenStore } from "@/lib/token-store-app";
import { main as inviteMain } from "../scripts/invite.mjs";
import { main as userMain } from "../scripts/user.mjs";
import { freshAppDb, seedUser } from "./isolation/harness";
import { scriptedPlatform, type Scripted } from "./lane71724-script-deps";

// converge/final type-checks the tests and types the .mjs through allowJs: called as
// tests/isolation/invite-user-scripts.test.ts calls them (lane 71721's port).
const invite = inviteMain as (...args: unknown[]) => ReturnType<typeof inviteMain>;
const user = userMain as (...args: unknown[]) => ReturnType<typeof userMain>;

const ADMIN = "aaaaaaaaaaaa";
let db: ReturnType<typeof freshAppDb>;
let sp: Scripted;
const q = async (sql: string, args: Record<string, string | number | null> = {}) => (await db.raw().execute({ sql, args })).rows;

beforeEach(async () => {
  db = freshAppDb();
  sp = scriptedPlatform(db.url);
  vi.stubEnv("TOKEN_KEYS", `v1:${randomBytes(32).toString("base64")}`);
  vi.stubEnv("SIGNUPS", "invite");
  vi.stubEnv("AUTH_SECRET", "lane71724-auth-secret-0123456789");
  vi.spyOn(console, "error").mockImplementation(() => {});
  await appTokenStore().get(ADMIN as never);
  await seedUser(db.raw(), { uid: ADMIN, status: "active", admin: true });
});
afterEach(() => {
  db.close();
  sp.cleanup();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

async function request(email = "sam@example.com"): Promise<string> {
  const r = await createJoinRequest({ email, name: "Sam", agreed: true, now: sp.clock.now });
  if (!r.ok) throw new Error(r.reason);
  return r.id;
}
const friendRow = async () => (await q("SELECT uid, status, account_id FROM users WHERE is_admin = 0"))[0] ?? null;
const listOut = async () => {
  sp.logs.length = 0;
  expect(await invite(["--list"], sp.deps())).toBe(0);
  return sp.logs.join("\n");
};
const linkGet = async (t: string) => {
  const { GET } = await import("@/app/api/join/link/route");
  return GET(new Request(`https://lazy.example/api/join/link?t=${t}`));
};

describe("4a. a pending request", () => {
  it("--list shows it pending with no uid; --approve provisions it and prints a working link", async () => {
    const rid = await request();
    expect(await listOut()).toMatch(new RegExp(`^${rid}  pending  sam@example.com  "Sam"`, "m"));
    expect(await invite(["--approve", rid], sp.deps())).toBe(0);
    expect((await friendRow())?.status).toBe("invited");
    expect((await linkGet(sp.linkToken()!)).headers.get("set-cookie")).toMatch(/^lb-request=/);
  });

  it("--revoke given the pending request's id (not a uid) does not report a withdrawal it did not make", async () => {
    const rid = await request();
    sp.logs.length = 0;
    const code = await invite(["--revoke", rid], sp.deps());
    const stillPending = (await q("SELECT status FROM requests WHERE id = :r", { r: rid }))[0]?.status === "pending";
    expect(stillPending).toBe(true);
    expect({ code, said: sp.logs.join("\n") }, "a revoke that matched no users row").not.toEqual({ code: 0, said: `withdrew ${rid}` });
  });
});

describe("4b. a provisioning crash midway", () => {
  it("crash before the database exists: --list shows provisioning; --approve resumes it; --revoke removes it", async () => {
    const rid = await request();
    sp.hooks.onCreate = () => {
      throw new Error("scripted crash at create");
    };
    await expect(invite(["--approve", rid], sp.deps())).rejects.toThrow(/crash/);
    const p = await friendRow();
    expect(p?.status).toBe("provisioning");
    expect(await listOut()).toContain(`(uid ${p!.uid}, provisioning)`);
    sp.hooks.onCreate = undefined;
    expect(await invite(["--approve", rid], sp.deps())).toBe(0);
    expect(await friendRow()).toMatchObject({ uid: p!.uid, status: "invited" });
    expect(await invite(["--revoke", String(p!.uid)], sp.deps())).toBe(0);
    expect(await friendRow()).toBeNull();
    expect(sp.dbs[`lb-u-${p!.uid}`]).toBeUndefined();
  });

  it("crash after the database exists, before its schema and owner key: --revoke removes the row and the database", async () => {
    // The script's header: "A crash leaves a `provisioning` row that --approve on the same request resumes and
    // --revoke removes."
    const rid = await request();
    sp.hooks.failOpen = (url) => url.includes("lb-u-");
    await expect(invite(["--approve", rid], sp.deps())).rejects.toThrow(/cannot open/);
    const p = await friendRow();
    expect(p?.status).toBe("provisioning");
    expect(sp.dbs[`lb-u-${p!.uid}`]).toBeDefined();
    sp.hooks.failOpen = undefined;
    sp.logs.length = 0;
    const code = await invite(["--revoke", String(p!.uid)], sp.deps());
    expect({ code, said: sp.logs.join("\n"), row: (await friendRow())?.status ?? null, db: Boolean(sp.dbs[`lb-u-${p!.uid}`]) }).toEqual({
      code: 0,
      said: `withdrew ${p!.uid}`,
      row: null,
      db: false,
    });
  });

  it("crash after the database exists, before its schema and owner key: --approve resumes it to a working invite", async () => {
    const rid = await request();
    sp.hooks.failOpen = (url) => url.includes("lb-u-");
    await expect(invite(["--approve", rid], sp.deps())).rejects.toThrow(/cannot open/);
    sp.hooks.failOpen = undefined;
    expect(await invite(["--approve", rid], sp.deps())).toBe(0);
    const p = await friendRow();
    expect(p?.status).toBe("invited");
    const friend = createClient({ url: sp.fileFor(`lb-u-${p!.uid}-remtbkv.example`) });
    expect((await friend.execute("SELECT value FROM meta WHERE key = 'owner_uid'")).rows[0].value).toBe(p!.uid);
    friend.close();
    const o = await resolveSignIn({ id: "sam-sp", account_id: "acct-sam" }, sp.clock.now, rid);
    expect(o.kind === "allowed" && o.user.uid).toBe(p!.uid);
  });

  it("crash after the schema and owner key, before the final batch: --approve resumes; --revoke removes", async () => {
    const rid = await request();
    expect(await invite(["--approve", rid], sp.deps())).toBe(0);
    const p = (await friendRow())!;
    // What a crash between the owner-key check and the final batch leaves: the row still provisioning, the request
    // still pending but linked, no join hash, the database complete.
    await q("UPDATE users SET status = 'provisioning' WHERE uid = :u", { u: String(p.uid) });
    await q("UPDATE requests SET status = 'pending', join_hash = NULL WHERE id = :r", { r: rid });
    expect(await invite(["--approve", rid], sp.deps())).toBe(0);
    expect((await friendRow())?.status).toBe("invited");
    await q("UPDATE users SET status = 'provisioning' WHERE uid = :u", { u: String(p.uid) });
    expect(await invite(["--revoke", String(p.uid)], sp.deps())).toBe(0);
    expect(await friendRow()).toBeNull();
    expect(await q("SELECT count(*) AS n FROM requests")).toEqual([{ n: 0 }]);
  });
});

describe("4c. an approved, unclaimed invite", () => {
  it("--list shows it approved and invited; a re-approve mints a new link and the old one stops working", async () => {
    const rid = await request();
    expect(await invite(["--approve", rid], sp.deps())).toBe(0);
    const first = sp.linkToken()!;
    const p = (await friendRow())!;
    expect(await listOut()).toContain(`${rid}  approved (uid ${p.uid}, invited)`);
    expect(await invite(["--approve", rid], sp.deps())).toBe(0);
    const second = sp.linkToken()!;
    expect(second).not.toBe(first);
    expect((await linkGet(first)).headers.get("location")).toBe("/join?error=link");
    expect((await linkGet(second)).headers.get("set-cookie")).toMatch(/^lb-request=/);
    expect(await q("SELECT count(*) AS n FROM users WHERE is_admin = 0")).toEqual([{ n: 1 }]);
  });

  it("--revoke destroys its database and removes the row and the request; --approve then finds no request", async () => {
    const rid = await request();
    expect(await invite(["--approve", rid], sp.deps())).toBe(0);
    const p = (await friendRow())!;
    expect(await invite(["--revoke", String(p.uid)], sp.deps())).toBe(0);
    expect(sp.dbs[`lb-u-${p.uid}`]).toBeUndefined();
    expect(await friendRow()).toBeNull();
    await expect(invite(["--approve", rid], sp.deps())).rejects.toThrow(/no request/);
    expect(await listOut()).toContain("no open requests");
  });
});

describe("4d. an active (claimed) user", () => {
  it("--approve refuses the claimed request; --revoke refuses the user and leaves the database; --list omits it", async () => {
    const rid = await request();
    expect(await invite(["--approve", rid], sp.deps())).toBe(0);
    expect((await resolveSignIn({ id: "sam-sp", account_id: "acct-sam" }, sp.clock.now, rid)).kind).toBe("allowed");
    const p = (await friendRow())!;
    expect(p.status).toBe("active");
    await expect(invite(["--approve", rid], sp.deps())).rejects.toThrow(/is claimed/);
    expect(await invite(["--revoke", String(p.uid)], sp.deps())).toBe(1);
    expect(sp.dbs[`lb-u-${p.uid}`]).toBeDefined();
    expect((await friendRow())?.status).toBe("active");
    expect(await listOut()).toContain("no open requests");
  });
});

describe("4e. a deleted user", () => {
  it("after user.mjs --remove: --approve finds no request, --revoke refuses, --list shows nothing", async () => {
    const rid = await request();
    expect(await invite(["--approve", rid], sp.deps())).toBe(0);
    const o = await resolveSignIn({ id: "sam-sp", account_id: "acct-sam" }, sp.clock.now, rid);
    const uid = o.kind === "allowed" ? o.user.uid : "";
    expect(await user(["--remove", uid], sp.deps())).toBe(0);
    expect((await friendRow())?.status).toBe("deleted");
    await expect(invite(["--approve", rid], sp.deps())).rejects.toThrow(/no request/);
    expect(await invite(["--revoke", uid], sp.deps())).toBe(1);
    expect(await listOut()).toContain("no open requests");
  });

  it("a deleted row still holding a claimed request: --approve refuses it", async () => {
    const rid = await request();
    expect(await invite(["--approve", rid], sp.deps())).toBe(0);
    await resolveSignIn({ id: "sam-sp", account_id: "acct-sam" }, sp.clock.now, rid);
    await q("UPDATE users SET status = 'deleted' WHERE is_admin = 0");
    await expect(invite(["--approve", rid], sp.deps())).rejects.toThrow(/is claimed/);
  });
});

describe("4f. 71604-1 at origin/main: re-approve on a friend database at schema 1", () => {
  // tests/lane71604-1-invite-reapprove-schema1-db.test.ts on review/71604-port (5d29812a), its friend-database
  // rewrite unchanged: production's line provisions schema 1, so this is the database every invite has today.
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
  it("mints a new join link for an approved, unclaimed invite whose database is at schema 1", async () => {
    const rid = await request();
    expect(await invite(["--approve", rid], sp.deps())).toBe(0);
    const p = (await friendRow())!;
    const friend = createClient({ url: sp.fileFor(`lb-u-${p.uid}-remtbkv.example`) });
    await friend.executeMultiple(
      `DROP INDEX IF EXISTS idx_plays_listened_null; DROP INDEX IF EXISTS idx_plays_catalog; DROP TABLE plays; ${P4A_PLAYS};
       CREATE INDEX IF NOT EXISTS idx_plays_track ON plays (track_id);
       CREATE INDEX IF NOT EXISTS idx_plays_played_at ON plays (played_at);
       CREATE INDEX IF NOT EXISTS idx_plays_skip_null ON plays (played_at) WHERE skipped IS NULL;
       CREATE INDEX IF NOT EXISTS idx_plays_context ON plays (context_uri);
       CREATE INDEX IF NOT EXISTS idx_plays_orphan_null ON plays (id) WHERE ctx_orphan IS NULL;
       UPDATE meta SET value = '1' WHERE key = 'schema_version';`,
    );
    friend.close();
    sp.logs.length = 0;
    let threw: unknown = null;
    let code: unknown = null;
    try {
      code = await invite(["--approve", rid], sp.deps());
    } catch (e) {
      threw = e;
    }
    expect(String(threw ?? ""), "the re-run must not die on the friend's schema-1 plays table").not.toMatch(/listened_ms/);
    expect(code).toBe(0);
    expect(sp.logs.join("\n")).toMatch(/\/api\/join\/link\?t=/);
  });
});
