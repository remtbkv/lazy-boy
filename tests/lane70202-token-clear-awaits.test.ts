// Lane 70202, mutant T10: `void forUser(uid).clearSpotifyTokens()` in place of the await
// (token-store-owner.ts:31) passed the full suite, because the simulated store runs one query at
// a time, so the delete always lands before the next read. On it, clear() resolves before the
// row is gone and a failed delete never reaches the caller: Log out and the invalid_grant
// path would report a cleared grant that is still in the store. The store is stubbed.
import { describe, expect, it, vi } from "vitest";

let finish: (() => void) | null = null;
let fail = false;
vi.mock("@/lib/db", () => ({
  forUser: () => ({
    clearSpotifyTokens: () =>
      fail
        ? Promise.reject(new Error("store down"))
        : new Promise<void>((resolve) => {
            finish = resolve;
          }),
  }),
}));

const { ownerTokenStore } = await import("@/lib/token-store-owner");
const { mintUid } = await import("@/lib/identity");
const A = mintUid("aaaaaaaaaaaa");
const store = ownerTokenStore(() => A);

describe("ownerTokenStore.clear waits for the store", () => {
  it("does not resolve until the delete has", async () => {
    fail = false;
    let done = false;
    const p = store.clear(A).then(() => {
      done = true;
    });
    p.catch(() => {});
    await new Promise((r) => setTimeout(r, 20));
    expect(done).toBe(false);
    finish!();
    await p;
    expect(done).toBe(true);
  });

  it("a failed delete rejects into the caller", async () => {
    fail = true;
    await expect(store.clear(A)).rejects.toThrow("store down");
  });
});
