// Lane 71755, finding 71737 F7: a connected friend who sent /join's form again got a second request
// stored. The duplicate check counted only `pending` and `approved` requests, and the unique index
// covers only those, so the new `pending` row went in with no uid; the deletion drops requests by
// uid, so that e-mail outlived the friend's account by up to 14 days. Now a `claimed` request for
// the address refuses the form as a duplicate and stores nothing.
import { randomBytes } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createJoinRequest, dailySweeps } from "@/lib/app-db";
import { DELETION_SQL } from "@/lib/deletion";
import { appTokenStore } from "@/lib/token-store-app";
import { freshAppDb, seedUser } from "./isolation/harness";

const NOW = Date.now();
const FRIEND = "ffffffffffff";
let db: ReturnType<typeof freshAppDb>;
const q = async (sql: string, args: Record<string, string | number> = {}) => (await db.raw().execute({ sql, args })).rows;
const ask = (email: string) => createJoinRequest({ email, name: "", agreed: true, now: NOW });

beforeEach(async () => {
  db = freshAppDb();
  vi.stubEnv("TOKEN_KEYS", `v1:${randomBytes(32).toString("base64")}`);
  vi.stubEnv("SIGNUPS", "invite");
  await appTokenStore().get("aaaaaaaaaaaa" as never);
  await seedUser(db.raw(), { uid: "aaaaaaaaaaaa", status: "active", admin: true });
  await seedUser(db.raw(), { uid: FRIEND, status: "active" });
  await q(
    `INSERT INTO requests (id, email, name, status, created_at, status_at, terms_version, uid)
     VALUES ('rrrrrrrrrrr1', 'friend@example.com', 'Sam', 'claimed', :t, :t, 'v', :u)`,
    { t: NOW - 86_400_000, u: FRIEND },
  );
});
afterEach(() => {
  db.close();
  vi.unstubAllEnvs();
});

describe("71737 F7: a connected friend's address", () => {
  it("refuses a second request as a duplicate and stores nothing", async () => {
    expect(await ask("Friend@Example.com")).toEqual({ ok: false, reason: "duplicate" });
    expect(await q("SELECT id, status FROM requests ORDER BY id")).toEqual([{ id: "rrrrrrrrrrr1", status: "claimed" }]);
  });

  it("after the friend's deletion drops the claimed request, nothing with their e-mail is left", async () => {
    await ask("friend@example.com");
    await q("UPDATE users SET status = 'deleting' WHERE uid = :u", { u: FRIEND });
    await q(DELETION_SQL.dropRequest, { uid: FRIEND });
    await dailySweeps(NOW, 4 * 86_400_000);
    expect(await q("SELECT email FROM requests")).toEqual([]);
  });

  it("another address still gets in, and a deleted friend's address can ask again", async () => {
    expect((await ask("other@example.com")).ok).toBe(true);
    await q("DELETE FROM requests WHERE uid = :u", { u: FRIEND });
    expect((await ask("friend@example.com")).ok).toBe(true);
  });
});
