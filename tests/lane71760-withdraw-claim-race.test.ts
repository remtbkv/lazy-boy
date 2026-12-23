// Lane 71760, finding 71724 F5: an invite withdrawn (`invite.mjs --revoke`, the 14-day expiry) while the
// friend's claim is in flight. withdrawInvite moves the `invited` row to `provisioning` by compare-and-set
// before it destroys the database, so a claim landing during the destroy binds nothing, and a claim that
// landed before that move keeps the account: the withdrawal refuses and destroys nothing.
// Harness: tests/lane71724-invite-claim.test.ts's (a fresh app database file, the scripted Turso Platform API).
import { randomBytes } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createJoinRequest } from "@/lib/app-db";
import { DELETION_SQL, withdrawInvite, type DeletionDeps, type Stmt } from "@/lib/deletion";
import { resolveSignIn } from "@/lib/identity-read";
import { appTokenStore } from "@/lib/token-store-app";
import { main as inviteMain } from "../scripts/invite.mjs";
import { freshAppDb, seedApprovedInvite, seedUser } from "./isolation/harness";
import { scriptedPlatform, type Scripted } from "./lane71724-script-deps";

// converge/final types the .mjs through allowJs: called as tests/lane71724-invite-script-states.test.ts
// calls it (lane 71758).
const invite = inviteMain as (...args: unknown[]) => ReturnType<typeof inviteMain>;

const ADMIN = "aaaaaaaaaaaa";
const X = "xxxxxxxxxxxx";
const NOW = Date.now();
let db: ReturnType<typeof freshAppDb>;
let sp: Scripted;
const q = async (sql: string, args: Record<string, string | number> = {}) => (await db.raw().execute({ sql, args })).rows;
const profile = { id: "sp-x", account_id: "acct-x" };

beforeEach(async () => {
  db = freshAppDb();
  sp = scriptedPlatform(db.url);
  vi.stubEnv("TOKEN_KEYS", `v1:${randomBytes(32).toString("base64")}`);
  vi.stubEnv("SIGNUPS", "invite");
  vi.stubEnv("AUTH_SECRET", "lane71760-auth-secret-0123456789");
  vi.spyOn(console, "error").mockImplementation(() => {});
  await appTokenStore().get(ADMIN as never);
  await seedUser(db.raw(), { uid: ADMIN, status: "active", admin: true, accountId: "acct-rem", spotifyId: "rem" });
});
afterEach(() => {
  db.close();
  sp.cleanup();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

async function request(): Promise<string> {
  const r = await createJoinRequest({ email: "x@example.com", name: "", agreed: true, now: NOW });
  if (!r.ok) throw new Error(r.reason);
  return r.id;
}

describe("71724 F5: a withdrawal racing the friend's claim", () => {
  it("a claim landing while --revoke destroys the database binds nothing; the row, request and database go", async () => {
    const rid = await request();
    expect(await invite(["--approve", rid], sp.deps())).toBe(0);
    const [{ uid }] = await q("SELECT uid FROM users WHERE is_admin = 0");
    let claim: Awaited<ReturnType<typeof resolveSignIn>> | undefined;
    sp.hooks.onDelete = async () => {
      claim = await resolveSignIn(profile, NOW, rid);
    };
    expect(await invite(["--revoke", String(uid)], sp.deps())).toBe(0);
    expect(claim).toEqual({ kind: "refused", code: "AccessDenied" });
    expect(sp.logs.at(-1)).toBe(`withdrew ${uid}`);
    expect(await q("SELECT uid FROM users WHERE is_admin = 0")).toEqual([]);
    expect(await q("SELECT id FROM requests")).toEqual([]);
    expect(sp.dbs[`lb-u-${uid}`]).toBeUndefined();
    expect(await q("SELECT count(*) AS n FROM users WHERE account_id = 'acct-x'")).toEqual([{ n: 0 }]);
  });

  it("a claim that lands before the move keeps the account: the withdrawal refuses (status) and destroys nothing", async () => {
    const rid = await request();
    await seedApprovedInvite(db.raw(), { rid, uid: X, invitedAt: NOW - 1000 });
    const destroyed: string[] = [];
    const deps: DeletionDeps = {
      exec: async (stmts: Stmt[]) => {
        if (stmts[0].sql === DELETION_SQL.holdInvite) expect((await resolveSignIn(profile, NOW, rid)).kind).toBe("allowed");
        return (await db.raw().batch(stmts, "write")).map((r) => ({ rows: r.rows as Record<string, unknown>[], rowsAffected: r.rowsAffected }));
      },
      ownerOf: async () => X,
      databases: async () => [`lb-u-${X}`],
      destroy: async (name) => void destroyed.push(name),
      telemetry: { deleteUser: async () => {}, appendLifecycle: async () => {} },
      now: () => NOW,
      by: "test",
    };
    expect(await withdrawInvite(X, deps)).toEqual({ kind: "refused", reason: "status" });
    expect(destroyed).toEqual([]);
    expect(await q("SELECT status, account_id FROM users WHERE uid = :u", { u: X })).toEqual([{ status: "active", account_id: "acct-x" }]);
    expect((await q("SELECT status FROM requests WHERE id = :r", { r: rid }))[0].status).toBe("claimed");
  });

  it("with no claim, an invited row is withdrawn as before: database destroyed, row and request gone", async () => {
    const rid = await request();
    await seedApprovedInvite(db.raw(), { rid, uid: X, invitedAt: NOW - 1000 });
    const destroyed: string[] = [];
    const deps: DeletionDeps = {
      exec: async (stmts: Stmt[]) =>
        (await db.raw().batch(stmts, "write")).map((r) => ({ rows: r.rows as Record<string, unknown>[], rowsAffected: r.rowsAffected })),
      ownerOf: async () => X,
      databases: async () => [`lb-u-${X}`],
      destroy: async (name) => void destroyed.push(name),
      telemetry: { deleteUser: async () => {}, appendLifecycle: async () => {} },
      now: () => NOW,
      by: "test",
    };
    expect(await withdrawInvite(X, deps)).toEqual({ kind: "done" });
    expect(destroyed).toEqual([`lb-u-${X}`]);
    expect(await q("SELECT uid FROM users WHERE uid = :u", { u: X })).toEqual([]);
    expect(await q("SELECT id FROM requests")).toEqual([]);
  });

  // Converge keeps lane 71712 F6's release: a failed destroy puts the row back as it was found
  // (invite-user-scripts.test.ts pins it for --revoke), so 71760's "stays provisioning" is not landed (lane 71758).
  it("a destroy that fails puts the row back (invited), and the next withdrawal finishes it", async () => {
    const rid = await request();
    await seedApprovedInvite(db.raw(), { rid, uid: X, invitedAt: NOW - 1000 });
    let fail = true;
    const deps: DeletionDeps = {
      exec: async (stmts: Stmt[]) =>
        (await db.raw().batch(stmts, "write")).map((r) => ({ rows: r.rows as Record<string, unknown>[], rowsAffected: r.rowsAffected })),
      ownerOf: async () => X,
      databases: async () => [`lb-u-${X}`],
      destroy: async () => {
        if (fail) throw new Error("scripted platform 503");
      },
      telemetry: { deleteUser: async () => {}, appendLifecycle: async () => {} },
      now: () => NOW,
      by: "test",
    };
    expect(await withdrawInvite(X, deps)).toEqual({ kind: "pending", step: "destroy" });
    expect(await q("SELECT status FROM users WHERE uid = :u", { u: X })).toEqual([{ status: "invited" }]);
    fail = false;
    expect(await withdrawInvite(X, deps)).toEqual({ kind: "done" });
    expect(await q("SELECT uid FROM users WHERE uid = :u", { u: X })).toEqual([]);
  });
});
