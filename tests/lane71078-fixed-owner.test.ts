// Lane 71078, finding 71078-2 (property P-O3; shrunk cases from seeds 71078 / 20261217 and 424242).
// owner.ts:9-11: "Unset, the stored `me_id` stands in; with neither, this is the first login on an
// empty store and it is let through. A store error throws, which Auth.js turns into AccessDenied —
// fail closed." With OWNER_UID and SPOTIFY_OWNER_ID unset (phase1Owner() null), owner.ts:13 at
// 1d826c2a never asked the store (`admin ? await forUser(admin).getMeId() : null`) and :14 let
// every profile through; :15 now refuses.
// db.ts and identity.ts are mocked; no store is opened. Landed by lane 71115 with the fix.
import { afterEach, describe, expect, it, vi } from "vitest";

const st = vi.hoisted(() => ({ store: "throws" as "throws" | string, reads: 0 }));
vi.mock("@/lib/identity", () => ({ phase1Owner: () => null }));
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
});

describe("71078-2: isOwnerSignIn with OWNER_UID unset and SPOTIFY_OWNER_ID unset", () => {
  it("seed 424242 shrunk: the store holds me_id 'a', a profile with no id is not let through", async () => {
    st.store = "a";
    expect(await isOwnerSignIn(undefined)).toBe(false);
  });

  it("seeds 71078 / 20261217 shrunk: the store cannot be read, so the answer is not true (fail closed)", async () => {
    st.store = "throws";
    let answer: boolean | "threw";
    try {
      answer = await isOwnerSignIn(undefined);
    } catch {
      answer = "threw";
    }
    expect(answer).not.toBe(true);
  });
});
