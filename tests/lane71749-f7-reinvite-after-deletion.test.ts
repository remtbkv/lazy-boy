// Lane 71749, finding 71736 F7: after a day-4 deletion, "Ask Rem for a new invite" failed for
// about four days. The `deleted` row keeps account_id (UNIQUE) for five days so a returning
// sign-in is told the account was deleted and when; a returning sign-in found that row first and
// was refused AccountDeleted before the claim ran, and the claim could not bind the account_id
// anyway while the deleted row held it. Now a sign-in carrying an approved, claimable invite
// claims over the deleted row (which gives up its account_id in the claim's own transaction); one
// with nothing to claim is still told the account was deleted.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getAppMeta } from "@/lib/app-db";
import { resolveSignIn, signedInUser } from "@/lib/identity-read";
import { freshAppDb, seedApprovedInvite, seedUser } from "./isolation/harness";

const NOW = Date.UTC(2026, 11, 19, 9, 0);
const DAY = 86_400_000;
const A = "aaaaaaaaaaaa"; // the admin
const OLD = "oooooooooooo"; // the friend's deleted account
const NEW = "nnnnnnnnnnnn"; // the invite Rem approved for them again
const RID = "rrrrrrrrrrrr";
const AID = "acct-friend";
const profile = { id: "sp-friend", account_id: AID };
let db: ReturnType<typeof freshAppDb>;
const q = async (sql: string, args: Record<string, string | number | null> = {}) => (await db.raw().execute({ sql, args })).rows;
const row = async (uid: string) => (await q("SELECT status, account_id FROM users WHERE uid = :u", { u: uid }))[0];

async function request(rid: string, createdAt: number) {
  await q("INSERT INTO requests (id, email, name, status, created_at, status_at, terms_version) VALUES (:id, :e, 'Friend', 'pending', :t, :t, 'v1')", {
    id: rid,
    e: `${rid}@example.com`,
    t: createdAt,
  });
}

beforeEach(async () => {
  db = freshAppDb();
  await getAppMeta("schema_version");
  vi.stubEnv("SIGNUPS", "invite");
  vi.spyOn(console, "error").mockImplementation(() => {});
  await seedUser(db.raw(), { uid: A, status: "active", admin: true });
  await seedUser(db.raw(), { uid: OLD, status: "deleted", statusAt: NOW - DAY, accountId: AID });
});
afterEach(() => {
  db.close();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("71736 F7: a re-invite after a deletion works at once", () => {
  it("the approved invite claims over the deleted row: allowed as the new uid, the old row keeps no account_id", async () => {
    await request(RID, NOW - 2 * 3_600_000);
    await seedApprovedInvite(db.raw(), { rid: RID, uid: NEW, invitedAt: NOW - 3_600_000 });
    const o = await resolveSignIn(profile, NOW, RID);
    expect(o.kind).toBe("allowed");
    expect(o.kind === "allowed" && o.user.uid).toBe(NEW);
    expect(await row(NEW)).toEqual({ status: "active", account_id: AID });
    expect(await row(OLD)).toEqual({ status: "deleted", account_id: null });
    expect((await q("SELECT status FROM requests WHERE id = :r", { r: RID }))[0].status).toBe("claimed");
    // The jwt callback's read finds the new row.
    expect((await signedInUser(profile))?.uid).toBe(NEW);
  });

  it("without an invite the deleted row still answers AccountDeleted with its date, and keeps its account_id", async () => {
    const o = await resolveSignIn(profile, NOW, null);
    expect(o).toEqual({ kind: "refused", code: "AccountDeleted", deletedOn: new Date(NOW - DAY).toISOString().slice(0, 10) });
    expect(await row(OLD)).toEqual({ status: "deleted", account_id: AID });
  });

  it("a request cookie whose invite cannot be claimed (expired) changes nothing: AccountDeleted, account_id kept", async () => {
    await request(RID, NOW - 20 * DAY);
    await seedApprovedInvite(db.raw(), { rid: RID, uid: NEW, invitedAt: NOW - 15 * DAY });
    const o = await resolveSignIn(profile, NOW, RID);
    expect(o.kind === "refused" && o.code).toBe("AccountDeleted");
    expect(await row(OLD)).toEqual({ status: "deleted", account_id: AID });
    expect(await row(NEW)).toEqual({ status: "invited", account_id: null });
  });

  it("a request still pending (not approved) changes nothing", async () => {
    await request(RID, NOW - 3_600_000);
    const o = await resolveSignIn(profile, NOW, RID);
    expect(o.kind === "refused" && o.code).toBe("AccountDeleted");
    expect(await row(OLD)).toEqual({ status: "deleted", account_id: AID });
  });

  it("an account still `deleting` is refused even with a claimable invite", async () => {
    await q("UPDATE users SET status = 'deleting' WHERE uid = :u", { u: OLD });
    await request(RID, NOW - 2 * 3_600_000);
    await seedApprovedInvite(db.raw(), { rid: RID, uid: NEW, invitedAt: NOW - 3_600_000 });
    const o = await resolveSignIn(profile, NOW, RID);
    expect(o.kind === "refused" && o.code).toBe("AccountDeleted");
    expect(await row(OLD)).toEqual({ status: "deleting", account_id: AID });
    expect(await row(NEW)).toEqual({ status: "invited", account_id: null });
  });

  it("SIGNUPS=owner: no claim, AccountDeleted as before", async () => {
    vi.stubEnv("SIGNUPS", "owner");
    await request(RID, NOW - 2 * 3_600_000);
    await seedApprovedInvite(db.raw(), { rid: RID, uid: NEW, invitedAt: NOW - 3_600_000 });
    const o = await resolveSignIn(profile, NOW, RID);
    expect(o.kind === "refused" && o.code).toBe("AccountDeleted");
    expect(await row(OLD)).toEqual({ status: "deleted", account_id: AID });
  });
});
