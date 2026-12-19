// Finding 70157-1 (lane 70266, test ported from lane 70157's lane70157-veto-answers-null.test.ts).
// After an invalid_grant, getValidAccessToken answered null even when clearTokensIfStale kept the
// row because a fresh grant landed while the dead one was being refreshed (the fresh-row veto).
// null means "no row or the refresh token is dead ... sign in again" (its own comment, and the
// task getters' "Spotify session expired — log out and back in."). Now it re-reads the row after
// the clear and answers it when fresh, as the jwt callback does; a row really cleared still
// answers null.
// Real token core over the isolation harness's memory store; the token endpoint is scripted.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTokenCore } from "@/lib/token-core";
import { A, EXPIRED, FAR, memoryTokenStore } from "./isolation/harness";

beforeEach(() => {
  process.env.SPOTIFY_CLIENT_ID = "cid";
  process.env.SPOTIFY_CLIENT_SECRET = "csecret";
});
afterEach(() => vi.unstubAllGlobals());

describe("70157-1: a terminal refresh failure beside a live row", () => {
  it("a sign-in that lands during the dead grant's refresh: getValidAccessToken answers the new grant, not null", async () => {
    const mem = memoryTokenStore({ [A]: { accessToken: "at-revoked", refreshToken: "rt-revoked", expiresAt: EXPIRED } });
    const core = createTokenCore(mem.store);
    vi.stubGlobal("fetch", async () => {
      // The sign-in's plain upsert (setTokens) lands while the token call is out.
      await core.setTokens(A, { uid: A, accessToken: "at-signin", refreshToken: "rt-signin", expiresAt: FAR });
      return Response.json({ error: "invalid_grant" }, { status: 400 });
    });
    const got = await core.getValidAccessToken(A);
    console.log(`[70157-1] row=${mem.rows.get(A)?.accessToken} answer=${JSON.stringify(got && got.accessToken)}`);
    expect(mem.rows.get(A)?.accessToken).toBe("at-signin"); // the veto kept the live row
    expect(got).toEqual({ uid: A, accessToken: "at-signin", refreshToken: "rt-signin", expiresAt: FAR });
  });

  it("a winner's refresh that kept the same refresh token (the B4 replay): the veto keeps the row and it is the answer", async () => {
    const mem = memoryTokenStore({ [A]: { accessToken: "at-old", refreshToken: "rt-same", expiresAt: EXPIRED } });
    const core = createTokenCore(mem.store);
    vi.stubGlobal("fetch", async () => {
      // Another instance's refresh lands first; Spotify did not rotate the refresh token.
      // Lane 71710: production has no setRefreshedTokens (the cookie migration it served is gone); the
      // winner's write is a plain store write of its grant.
      await mem.store.set(A, { uid: A, accessToken: "at-winner", refreshToken: "rt-same", expiresAt: FAR });
      return Response.json({ error: "invalid_grant" }, { status: 400 });
    });
    const got = await core.getValidAccessToken(A);
    expect(mem.rows.get(A)?.accessToken).toBe("at-winner");
    expect(got).toEqual({ uid: A, accessToken: "at-winner", refreshToken: "rt-same", expiresAt: FAR });
  });

  it("control: a dead grant with nothing newer in the store still answers null and clears the row", async () => {
    const mem = memoryTokenStore({ [A]: { accessToken: "at-revoked", refreshToken: "rt-revoked", expiresAt: EXPIRED } });
    vi.stubGlobal("fetch", async () => Response.json({ error: "invalid_grant" }, { status: 400 }));
    expect(await createTokenCore(mem.store).getValidAccessToken(A)).toBeNull();
    expect(mem.rows.has(A)).toBe(false);
  });
});
