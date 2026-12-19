// Lane 71712 finding 6: `invite.mjs --revoke` (or the 14-day expiry) withdraws an invite while the
// friend's sign-in claims it. One of the two must win whole: either the claim lands first and the
// withdrawal destroys nothing, or the withdrawal holds the row first and the claim finds nothing.
// Never a claimed, `active` friend whose database the withdrawal destroyed.
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { claimInvite } from "@/lib/app-db";
import { withdrawInvite } from "@/lib/deletion";
import { seedApprovedInvite, seedUser } from "./isolation/harness";
import { world, type World } from "./lane71720-world";

const A = "aaaaaaaaaaaa";
const B = "bbbbbbbbbbbb";
const RID = "rrrrrrrrrrrb";
const NOW = Date.UTC(2026, 11, 20, 9, 0);
let w: World;

beforeEach(async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  w = await world(NOW);
  await seedUser(w.db.raw(), { uid: A, status: "active", admin: true });
  await w.q("INSERT INTO requests (id, email, name, status, created_at, status_at, terms_version) VALUES (:id, 'b@example.com', 'b', 'pending', :t, :t, 't1')", {
    id: RID,
    t: NOW - 3_600_000,
  });
  await seedApprovedInvite(w.db.raw(), { rid: RID, uid: B, invitedAt: NOW - 3_600_000 });
  await w.userFile(`lb-u-${B}`, B);
});
afterEach(() => {
  w.close();
  vi.restoreAllMocks();
});

const row = async () => (await w.q("SELECT status, account_id FROM users WHERE uid = :u", { u: B }))[0] ?? null;

it("a claim landing while the withdrawal destroys finds nothing to claim, and the withdrawal finishes", async () => {
  let claim: unknown = "not run";
  const d = w.deps();
  const out = await withdrawInvite(B, {
    ...d,
    destroy: async (name) => {
      if (claim === "not run") claim = await claimInvite(RID, `acct-${B}`, `sp-${B}`, NOW);
      await d.destroy(name);
    },
  });
  expect(claim).toBeNull();
  expect(out).toEqual({ kind: "done" });
  expect(await row()).toBeNull();
  expect(w.files.has(`lb-u-${B}`)).toBe(false);
  expect(await w.q("SELECT id FROM requests WHERE id = :id", { id: RID })).toEqual([]);
});

it("a claim landing before the withdrawal holds the row keeps the friend and their database", async () => {
  let claimed = false;
  const d = w.deps();
  const out = await withdrawInvite(B, {
    ...d,
    ownerOf: async (name) => {
      if (!claimed) {
        claimed = true;
        expect(await claimInvite(RID, `acct-${B}`, `sp-${B}`, NOW)).not.toBeNull();
      }
      return d.ownerOf(name);
    },
  });
  expect(claimed).toBe(true);
  expect(out).toEqual({ kind: "refused", reason: "status" });
  expect(await row()).toEqual({ status: "active", account_id: `acct-${B}` });
  expect(w.files.has(`lb-u-${B}`)).toBe(true);
  expect(w.destroyed).toEqual([]);
});
