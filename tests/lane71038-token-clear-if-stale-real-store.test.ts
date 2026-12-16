// Lane 71038, finding 71010-3: no test checked that clearTokensIfStale, through the real owner
// store, deletes a dead grant. Two mutants passed every file: token-store-owner.ts:31 dropping
// `freshAfterS` (db.ts's clearSpotifyTokens then binds `freshAfterS ?? 0` and never deletes), and
// token-core.ts:195 clearing with `Date.now() / 1000` in place of isFresh's `+ 60` bound (a
// revoked grant in its last 60 s is then kept). Under either, a revoked grant in its last 60 s
// stays in the store (under the first, any revoked grant).
// Real token core over ownerTokenStore on tests/setup.ts's throwaway SQLite file; the token
// endpoint is a scripted fetch. No store, no Spotify.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTokenCore } from "@/lib/token-core";
import { ownerTokenStore } from "@/lib/token-store-owner";
import { ownerStore, ownerUid } from "./owner-store";

beforeEach(() => {
  process.env.SPOTIFY_CLIENT_ID = "cid";
  process.env.SPOTIFY_CLIENT_SECRET = "csecret";
});
afterEach(() => {
  vi.unstubAllGlobals();
});

describe("71010-3: clearTokensIfStale through the real owner store", () => {
  it("a refused grant with 30 s left is deleted, and getValidAccessToken answers null", async () => {
    const calls: string[] = [];
    vi.stubGlobal("fetch", async (_input: RequestInfo | URL, init?: RequestInit) => {
      calls.push(new URLSearchParams(String(init?.body ?? "")).get("refresh_token") ?? "");
      return Response.json({ error: "invalid_grant" }, { status: 400 });
    });
    const uid = ownerUid();
    const db = ownerStore();
    await db.clearSpotifyTokens();
    // Not fresh (isFresh needs more than 60 s left), so it is refreshed; inside isFresh's bound
    // (now + 60) but after `now`, so only the + 60 bound deletes it.
    await db.setSpotifyTokens({ accessToken: "at-dead", refreshToken: "rt-dead", expiresAt: Math.floor(Date.now() / 1000) + 30 });
    const got = await createTokenCore(ownerTokenStore(() => uid)).getValidAccessToken(uid);
    const left = await db.getSpotifyTokens();
    console.log(`[71038] calls=${JSON.stringify(calls)} got=${JSON.stringify(got)} row=${JSON.stringify(left)}`);
    expect(calls).toEqual(["rt-dead"]);
    expect(got).toBeNull();
    expect(left).toBeNull();
  });
});
