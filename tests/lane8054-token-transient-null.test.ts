// Lane 8054, finding 8024-4 (lane 8024's audit). getValidAccessToken's comment says null means "the
// user has no row or the refresh token is dead", and the long-task token getters (actions.ts
// refreshingToken, playlists-sync.ts's library-scan getter) read null as "Spotify session expired —
// log out and back in." A transient refresh failure (token endpoint 5xx, rate limit, network) must
// therefore not answer null: the grant is alive and the row is kept.
// Real token core over the harness's memory store and a scripted token endpoint. No store, no Spotify.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTokenCore, RefreshError } from "@/lib/token-core";
import { A, EXPIRED, memoryTokenStore } from "./isolation/harness";

beforeEach(() => {
  process.env.SPOTIFY_CLIENT_ID = "cid";
  process.env.SPOTIFY_CLIENT_SECRET = "csecret";
});
afterEach(() => {
  vi.unstubAllGlobals();
});

function tokenEndpoint(answer: () => Response) {
  const calls: number[] = [];
  vi.stubGlobal("fetch", async () => {
    calls.push(Date.now());
    return answer();
  });
  return calls;
}

describe("8024-4: getValidAccessToken on a transient refresh failure", () => {
  it("a 503 from the token endpoint is not answered with null (null reads as a dead session)", async () => {
    const calls = tokenEndpoint(() => new Response("{}", { status: 503 }));
    const mem = memoryTokenStore({ [A]: { accessToken: "old", refreshToken: "rt", expiresAt: EXPIRED } });
    const core = createTokenCore(mem.store);
    const out = await core.getValidAccessToken(A).then(
      (t) => (t === null ? "null" : "token"),
      (e: unknown) => (e instanceof RefreshError && !e.terminal ? "transient RefreshError" : `other: ${String(e)}`),
    );
    console.log(`[8024-4] 503 x${calls.length}: getValidAccessToken -> ${out}; row kept=${mem.rows.has(A)}`);
    expect(out).toBe("transient RefreshError");
    expect(mem.rows.get(A)?.refreshToken).toBe("rt");
  });

  it("control: a dead grant (invalid_grant) still answers null and clears the row", async () => {
    tokenEndpoint(() => new Response(JSON.stringify({ error: "invalid_grant" }), { status: 400 }));
    const mem = memoryTokenStore({ [A]: { accessToken: "old", refreshToken: "rt", expiresAt: EXPIRED } });
    const core = createTokenCore(mem.store);
    expect(await core.getValidAccessToken(A)).toBeNull();
    expect(mem.rows.has(A)).toBe(false);
  });

  it("control: no row answers null", async () => {
    tokenEndpoint(() => new Response("{}", { status: 503 }));
    const mem = memoryTokenStore({});
    const core = createTokenCore(mem.store);
    expect(await core.getValidAccessToken(A)).toBeNull();
  });
});
