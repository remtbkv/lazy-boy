// Lane 8599, finding 70117-2 (ported from lane 70117's lane70117-logout-refresh-race.test.ts).
// logout (src/app/(app)/actions.ts) clears the token row "so the background cron can't keep
// syncing post-logout", with a bare DELETE that ignores the `spotify_refresh` lock. A refresh
// already holding the lock (a cron tick, a render on another instance) used to write its new
// tokens back with an unconditional upsert AFTER the delete, restoring the row and the grant.
// The refresh's write is now a compare-and-set on the refresh token it refreshed from; sign-in
// keeps the plain upsert.
//
// Real token-core + the Phase 1 token store (token-store-owner.ts) + db.ts on the throwaway
// SQLite file from tests/setup.ts; the Spotify token endpoint is a stubbed fetch, held open in
// the race case until the logout's delete has run.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTokenCore } from "@/lib/token-core";
import { ownerTokenStore } from "@/lib/token-store-owner";
import { ownerStore, ownerUid } from "./owner-store";

const EXPIRED = () => Math.floor(Date.now() / 1000) - 10; // the next read refreshes

/** The token endpoint: answers access "new", refresh "r2" once `gate` resolves. */
function tokenEndpoint(gate: Promise<void> = Promise.resolve()) {
  const calls = { n: 0 };
  vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
    const u = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (!u.startsWith("https://accounts.spotify.com/")) throw new Error(`unexpected fetch ${u}`);
    calls.n++;
    await gate;
    return Response.json({ access_token: "new", refresh_token: "r2", expires_in: 3600 });
  });
  return calls;
}

beforeEach(async () => {
  await ownerStore().clearSpotifyTokens();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("70117-2: a logout during an in-flight refresh stays logged out", () => {
  it("the refresh that lands after the delete does not restore the token row", async () => {
    const uid = ownerUid();
    const store = ownerStore();
    await store.setSpotifyTokens({ accessToken: "old", refreshToken: "r1", expiresAt: EXPIRED() });

    let release!: () => void;
    const calls = tokenEndpoint(new Promise<void>((r) => (release = r)));

    const core = createTokenCore(ownerTokenStore(() => uid));
    const tick = core.getValidAccessToken(uid); // the cron tick's refresh, lock taken
    await vi.waitFor(() => expect(calls.n).toBe(1));

    await store.clearSpotifyTokens(); // logout's after()
    expect(await store.getSpotifyTokens()).toBeNull();

    release();
    await tick.catch(() => null);

    expect(await store.getSpotifyTokens(), "the token row is back after logout cleared it").toBeNull();
  });

  it("control: a refresh with no logout in between still writes its new tokens", async () => {
    const uid = ownerUid();
    const store = ownerStore();
    await store.setSpotifyTokens({ accessToken: "old", refreshToken: "r1", expiresAt: EXPIRED() });
    const calls = tokenEndpoint();

    const core = createTokenCore(ownerTokenStore(() => uid));
    const got = await core.getValidAccessToken(uid);

    expect(calls.n).toBe(1);
    expect(got?.accessToken).toBe("new");
    expect(await store.getSpotifyTokens()).toMatchObject({ accessToken: "new", refreshToken: "r2" });
  });

  it("control: sign-in's write still lands on a cleared row (the plain upsert)", async () => {
    const uid = ownerUid();
    const store = ownerStore();
    expect(await store.getSpotifyTokens()).toBeNull();

    const core = createTokenCore(ownerTokenStore(() => uid));
    await core.setTokens(uid, { uid, accessToken: "signin", refreshToken: "r9", expiresAt: EXPIRED() + 3610 });

    expect(await store.getSpotifyTokens()).toMatchObject({ accessToken: "signin", refreshToken: "r9" });
  });
});
