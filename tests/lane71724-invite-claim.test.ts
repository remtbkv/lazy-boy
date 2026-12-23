// Lane 71724: the invite claim at sign-in (PLAN.md §5.1, §12.1; identity-read.ts resolveSignIn, app-db.ts
// claimInvite), attacked. An account Spotify allowlists but Rem has not approved, an invite approved then
// revoked, a claim racing in two tabs, a second Spotify account carrying the first's cookie, and a Spotify id that
// changes between invite and claim (account_id is the link, §12.1, 01e §5.5). Each `it` is one check; a red one
// is a finding (REPORT.md in the lane folder).
//
// Harness: tests/isolation/t9-claim.test.ts's (a fresh app database file, resolveSignIn called as the signIn
// callback calls it with the request id request-cookie.ts verified) and the scripted Turso Platform API of
// tests/lane71724-script-deps.ts for invite.mjs. No real store, Spotify, Turso or Vercel.
import { randomBytes } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { claimInvite, createJoinRequest } from "@/lib/app-db";
import { resolveSignIn, signedInUser } from "@/lib/identity-read";
import { appTokenStore } from "@/lib/token-store-app";
import { main as inviteMain } from "../scripts/invite.mjs";
import { freshAppDb, seedApprovedInvite, seedUser } from "./isolation/harness";
import { scriptedPlatform, type Scripted } from "./lane71724-script-deps";

// converge/final type-checks the tests and types the .mjs through allowJs: called as
// tests/isolation/invite-user-scripts.test.ts calls it (lane 71721's port).
const invite = inviteMain as (...args: unknown[]) => ReturnType<typeof inviteMain>;

const ADMIN = "aaaaaaaaaaaa";
const X = "xxxxxxxxxxxx";
const NOW = Date.now();
const DAY = 86_400_000;
let db: ReturnType<typeof freshAppDb>;
let sp: Scripted;
const q = async (sql: string, args: Record<string, string | number> = {}) => (await db.raw().execute({ sql, args })).rows;
const profile = (who: string, id = `sp-${who}`) => ({ id, account_id: `acct-${who}` });

beforeEach(async () => {
  db = freshAppDb();
  sp = scriptedPlatform(db.url);
  vi.stubEnv("TOKEN_KEYS", `v1:${randomBytes(32).toString("base64")}`);
  vi.stubEnv("SIGNUPS", "invite");
  vi.stubEnv("AUTH_SECRET", "lane71724-auth-secret-0123456789");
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

async function request(email: string, now = NOW): Promise<string> {
  const r = await createJoinRequest({ email, name: "", agreed: true, now });
  if (!r.ok) throw new Error(r.reason);
  return r.id;
}
async function approved(email = "x@example.com"): Promise<string> {
  const rid = await request(email);
  await seedApprovedInvite(db.raw(), { rid, uid: X, invitedAt: NOW - DAY });
  return rid;
}
const snapshot = async () =>
  JSON.stringify([
    await q("SELECT uid, account_id, spotify_id, status, claimed_at FROM users ORDER BY uid"),
    await q("SELECT id, status, uid, join_hash FROM requests ORDER BY id"),
  ]);

describe("2a. allowlisted on Spotify, not approved by Rem", () => {
  it("with no cookie, or a pending request's cookie, the account is refused and nothing is written", async () => {
    const rid = await request("x@example.com");
    const before = await snapshot();
    expect(await resolveSignIn(profile("x"), NOW, null)).toEqual({ kind: "refused", code: "AccessDenied" });
    expect(await resolveSignIn(profile("x"), NOW, rid)).toEqual({ kind: "refused", code: "AccessDenied" });
    expect(await snapshot()).toBe(before);
    expect(await signedInUser(profile("x"))).toBeNull();
  });

  it("a request mid-approval (the users row still provisioning) is refused and nothing is written", async () => {
    const rid = await request("x@example.com");
    sp.hooks.onCreate = () => {
      throw new Error("scripted crash after the reservation");
    };
    await expect(invite(["--approve", rid], sp.deps())).rejects.toThrow(/crash/);
    expect((await q("SELECT status FROM users WHERE is_admin = 0"))[0].status).toBe("provisioning");
    const before = await snapshot();
    expect(await resolveSignIn(profile("x"), NOW, rid)).toEqual({ kind: "refused", code: "AccessDenied" });
    expect(await snapshot()).toBe(before);
  });
});

describe("2b. approved, then revoked", () => {
  it("after invite.mjs --revoke the old cookie claims nothing and the old link opens nothing", async () => {
    const rid = await request("x@example.com");
    expect(await invite(["--approve", rid], sp.deps())).toBe(0);
    const token = sp.linkToken()!;
    const [{ uid }] = await q("SELECT uid FROM users WHERE is_admin = 0");
    expect(await invite(["--revoke", String(uid)], sp.deps())).toBe(0);
    expect(await resolveSignIn(profile("x"), NOW, rid)).toEqual({ kind: "refused", code: "AccessDenied" });
    const { GET } = await import("@/app/api/join/link/route");
    const r = await GET(new Request(`https://lazy.example/api/join/link?t=${token}`));
    expect(r.headers.get("location")).toBe("/join?error=link");
    expect(r.headers.get("set-cookie")).toBeNull();
    expect(await q("SELECT count(*) AS n FROM users WHERE account_id = 'acct-x'")).toEqual([{ n: 0 }]);
  });

  it("claimed, then disabled by user.mjs: the friend's next sign-in is refused as disabled", async () => {
    const rid = await approved();
    expect((await resolveSignIn(profile("x"), NOW, rid)).kind).toBe("allowed");
    await q("UPDATE users SET status = 'disabled', session_epoch = session_epoch + 1 WHERE uid = :u", { u: X });
    expect(await resolveSignIn(profile("x"), NOW + 1, rid)).toEqual({ kind: "refused", code: "AccountDisabled" });
  });

  it("a revoke that lands while the friend's claim is in flight leaves no active user without a database", async () => {
    // invite.mjs --revoke reads the row (invited), destroys lb-u-<uid>, then deletes the row only if it is still
    // invited and unbound. The friend's sign-in claims the invite while the destroy is in flight.
    const rid = await request("x@example.com");
    expect(await invite(["--approve", rid], sp.deps())).toBe(0);
    const [{ uid }] = await q("SELECT uid FROM users WHERE is_admin = 0");
    const seen: { claim?: Awaited<ReturnType<typeof resolveSignIn>> } = {};
    sp.hooks.onDelete = async () => {
      seen.claim = await resolveSignIn(profile("x"), NOW, rid);
    };
    const code = await invite(["--revoke", String(uid)], sp.deps());
    const [row] = await q("SELECT status FROM users WHERE uid = :u", { u: String(uid) });
    const dbExists = Boolean(sp.dbs[`lb-u-${uid}`]);
    const said = `revoke exit ${code}, printed ${JSON.stringify(sp.logs.at(-1))}`;
    expect({ claim: seen.claim?.kind, status: row?.status ?? null, dbExists }, `the claim won, the database is gone, the user is active (${said})`).not.toEqual({
      claim: "allowed",
      status: "active",
      dbExists: false,
    });
  });
});

describe("2c. a claim racing in two tabs", () => {
  it("one account in two tabs: one row bound, at most one claim, both tabs land on the same uid or one is refused", async () => {
    const rid = await approved();
    const outs = await Promise.all([resolveSignIn(profile("x"), NOW, rid), resolveSignIn(profile("x"), NOW, rid)]);
    const allowed = outs.filter((o) => o.kind === "allowed");
    expect(allowed.length).toBeGreaterThanOrEqual(1);
    for (const o of allowed) expect(o.kind === "allowed" && o.user.uid).toBe(X);
    expect(await q("SELECT uid, account_id, status FROM users WHERE is_admin = 0")).toEqual([{ uid: X, account_id: "acct-x", status: "active" }]);
    expect((await q("SELECT status FROM requests WHERE id = :r", { r: rid }))[0].status).toBe("claimed");
  });

  it("two accounts racing on one cookie: exactly one wins, the other is refused and has no row", async () => {
    const rid = await approved();
    const outs = await Promise.all([resolveSignIn(profile("x"), NOW, rid), resolveSignIn(profile("z"), NOW, rid)]);
    expect(outs.filter((o) => o.kind === "allowed").length).toBe(1);
    expect(outs.filter((o) => o.kind === "refused").length).toBe(1);
    const bound = await q("SELECT account_id FROM users WHERE is_admin = 0");
    expect(bound.length).toBe(1);
    const loser = bound[0].account_id === "acct-x" ? "acct-z" : "acct-x";
    expect(await q("SELECT count(*) AS n FROM users WHERE account_id = :a", { a: loser })).toEqual([{ n: 0 }]);
  });

  it("twenty concurrent claims of one invite by twenty accounts bind exactly one", async () => {
    const rid = await approved();
    const outs = await Promise.all(Array.from({ length: 20 }, (_, i) => claimInvite(rid, `acct-${i}`, `sp-${i}`, NOW)));
    expect(outs.filter(Boolean).length).toBe(1);
    expect(await q("SELECT count(*) AS n FROM users WHERE is_admin = 0 AND account_id IS NOT NULL")).toEqual([{ n: 1 }]);
  });
});

describe("2d. a second Spotify account and the first's invite", () => {
  it("after friend X claims, another allowlisted account carrying X's cookie is refused and X's row is untouched", async () => {
    const rid = await approved();
    expect((await resolveSignIn(profile("x"), NOW, rid)).kind).toBe("allowed");
    const before = await snapshot();
    expect(await resolveSignIn(profile("z"), NOW + 1, rid)).toEqual({ kind: "refused", code: "AccessDenied" });
    expect(await snapshot()).toBe(before);
  });

  it("an existing friend carrying another's cookie signs in as themselves; the other's invite stays open", async () => {
    await seedUser(db.raw(), { uid: "bbbbbbbbbbbb", status: "active", accountId: "acct-b", spotifyId: "sp-b" });
    const rid = await approved();
    const o = await resolveSignIn(profile("b"), NOW, rid);
    expect(o.kind === "allowed" && o.user.uid).toBe("bbbbbbbbbbbb");
    expect(await q("SELECT status, account_id FROM users WHERE uid = :u", { u: X })).toEqual([{ status: "invited", account_id: null }]);
  });

  it("the admin carrying a friend's cookie signs in as the admin and claims nothing", async () => {
    const rid = await approved();
    const o = await resolveSignIn({ id: "rem", account_id: "acct-rem" }, NOW, rid);
    expect(o.kind === "allowed" && o.user.uid).toBe(ADMIN);
    expect(await q("SELECT status FROM users WHERE uid = :u", { u: X })).toEqual([{ status: "invited" }]);
  });

  it("the cookie is a bearer: an allowlisted account with no row that holds X's cookie before X signs in takes X's invite", async () => {
    // Recorded as designed (FASTPATH.md §5: a bearer of one request; the claim binds whoever presents it). The
    // invite names no Spotify account, since development mode returns no e-mail, so Spotify's allowlist is the only
    // gate on who that can be. Pinned so a change to either rule is seen.
    const rid = await approved();
    const z = await resolveSignIn(profile("z"), NOW, rid);
    expect(z.kind === "allowed" && z.user.uid).toBe(X);
    expect(await resolveSignIn(profile("x"), NOW + 1, rid)).toEqual({ kind: "refused", code: "AccessDenied" });
  });
});

describe("2e. a Spotify id change between invite and claim (account_id is the link)", () => {
  it("the invite's placeholder id is replaced at the claim; a later sign-in with a changed id is the same uid and follows the id", async () => {
    const rid = await approved();
    expect((await q("SELECT spotify_id FROM users WHERE uid = :u", { u: X }))[0].spotify_id).toBe(`invite:${rid}`);
    expect((await resolveSignIn(profile("x", "old-id"), NOW, rid)).kind).toBe("allowed");
    const o = await resolveSignIn(profile("x", "new-id"), NOW + 1, null);
    expect(o.kind === "allowed" && o.user.uid).toBe(X);
    expect((await q("SELECT spotify_id FROM users WHERE uid = :u", { u: X }))[0].spotify_id).toBe("new-id");
  });

  it("another account presenting the friend's old Spotify id (or the invite's placeholder id) matches nothing", async () => {
    const rid = await approved();
    expect((await resolveSignIn(profile("x", "old-id"), NOW, rid)).kind).toBe("allowed");
    await resolveSignIn(profile("x", "new-id"), NOW + 1, null);
    expect(await resolveSignIn({ id: "old-id", account_id: "acct-other" }, NOW + 2, null)).toEqual({ kind: "refused", code: "AccessDenied" });
    const rid2 = await request("y@example.com");
    await seedApprovedInvite(db.raw(), { rid: rid2, uid: "yyyyyyyyyyyy", invitedAt: NOW - DAY });
    expect(await resolveSignIn({ id: `invite:${rid2}`, account_id: "acct-other" }, NOW + 2, null)).toEqual({ kind: "refused", code: "AccessDenied" });
    expect(await resolveSignIn({ id: "rem", account_id: "acct-other" }, NOW + 2, null)).toEqual({ kind: "refused", code: "AccessDenied" });
  });

  it("a profile with no account_id is refused before any write, even with an approved cookie", async () => {
    const rid = await approved();
    const before = await snapshot();
    expect(await resolveSignIn({ id: "sp-x" }, NOW, rid)).toEqual({ kind: "refused", code: "NoAccountId" });
    expect(await resolveSignIn({ id: "sp-x", account_id: "" }, NOW, rid)).toEqual({ kind: "refused", code: "NoAccountId" });
    expect(await snapshot()).toBe(before);
  });
});

describe("2f. expiry and a returning deleted account", () => {
  it("an invite over 14 days old is not claimed by its cookie", async () => {
    const rid = await request("x@example.com");
    await seedApprovedInvite(db.raw(), { rid, uid: X, invitedAt: NOW - 14 * DAY - 1 });
    expect(await resolveSignIn(profile("x"), NOW, rid)).toEqual({ kind: "refused", code: "AccessDenied" });
    expect((await q("SELECT status FROM users WHERE uid = :u", { u: X }))[0].status).toBe("invited");
  });

  it("an account deleted within five days and invited again claims the fresh approved invite (lane 71749, 71736 F7)", async () => {
    // Was: refused as deleted even with the invite's cookie (PLAN §12.3 step 5's kept row). Since
    // lane 71749's F7 a sign-in carrying an approved invite for the same account claims over the
    // `deleted` row, which then keeps no account_id; without one it is still told when the account
    // was deleted (tests/lane71749-f7-reinvite-after-deletion.test.ts).
    await seedUser(db.raw(), { uid: "dddddddddddd", status: "deleted", accountId: "acct-x", statusAt: NOW - DAY });
    const rid = await approved();
    const o = await resolveSignIn(profile("x"), NOW, rid);
    expect(o).toMatchObject({ kind: "allowed" });
    expect((await q("SELECT status FROM users WHERE uid = :u", { u: X }))[0].status).toBe("active");
    expect((await q("SELECT account_id FROM users WHERE uid = 'dddddddddddd'"))[0].account_id).toBeNull();
  });
});
