// Lane 71253 (hand mutant O1 over src/lib/owner.ts since dc08bc65): owner.ts:10-11 "A store error
// throws, which Auth.js turns into AccessDenied — fail closed." No test makes the owner's me_id read
// fail with OWNER_UID set: lane71078-fixed-owner mocks phase1Owner() to null, so :15 refuses before
// :16 reads, and owner-signin.test.ts's store never fails. With `.getMeId().catch(() => null)` at
// :16, a failed read becomes "no owner yet" and :17 `if (!owner) return true;` lets any account sign in.
// db.ts and identity.ts are mocked; no store is opened.
// Finding 71253-1, landed by lane 71286.
import { afterEach, describe, expect, it, vi } from "vitest";

const st = vi.hoisted(() => ({ store: "throws" as "throws" | string | null, reads: 0 }));
vi.mock("@/lib/identity", () => ({ phase1Owner: () => "ownerownerow" }));
vi.mock("@/lib/db", () => ({
  forUser: () => ({
    getMeId: async () => {
      st.reads++;
      if (st.store === "throws") throw new Error("store read failed (stub)");
      return st.store;
    },
  }),
}));
const { isOwnerSignIn } = await import("@/lib/owner");

afterEach(() => {
  delete process.env.SPOTIFY_OWNER_ID;
  st.reads = 0;
});

describe("isOwnerSignIn with OWNER_UID set, SPOTIFY_OWNER_ID unset", () => {
  it("O1: the owner's me_id cannot be read, so sign-in throws (AccessDenied), never true", async () => {
    delete process.env.SPOTIFY_OWNER_ID;
    st.store = "throws";
    await expect(isOwnerSignIn("friend")).rejects.toThrow("store read failed (stub)");
    expect(st.reads).toBe(1);
  });

  it("control: a stored me_id admits its owner alone, an empty store admits the first login", async () => {
    st.store = "rem";
    expect(await isOwnerSignIn("rem")).toBe(true);
    expect(await isOwnerSignIn("friend")).toBe(false);
    st.store = null;
    expect(await isOwnerSignIn("anyone")).toBe(true);
  });
});
