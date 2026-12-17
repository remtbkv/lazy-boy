// Lane 8024's token-core finding 8024-1, run against the core with the two-user memory store and a
// scripted token endpoint (tests/isolation/harness.ts). No store, no Spotify.
//   8024-1: a 429 from the token endpoint carries Retry-After; the core retried inside a second
//           regardless (token-core.ts:104-106 at 37edb7b3^), three token calls per request.
// Copied by lane 8054 from lane 8024's lane8024-token-refresh.test.ts: the 8024-1 block only (its
// 8024-3 block is a red test for an unqueued PLAUSIBLE finding, its 8024-4 block a characterization
// that lane8054-token-transient-null.test.ts replaces).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTokenCore } from "@/lib/token-core";
import { A, EXPIRED, memoryTokenStore } from "./isolation/harness";

beforeEach(() => {
  process.env.SPOTIFY_CLIENT_ID = "cid";
  process.env.SPOTIFY_CLIENT_SECRET = "csecret";
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function tokenEndpoint(answer: () => Response) {
  const calls: number[] = [];
  vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (!url.startsWith("https://accounts.spotify.com/api/token")) throw new Error(`unexpected ${url}`);
    calls.push(Date.now());
    return answer();
  });
  return calls;
}

describe("8024-1: token endpoint 429 with Retry-After", () => {
  it("does not call the token endpoint again before Retry-After has passed", async () => {
    const calls = tokenEndpoint(
      () => new Response(JSON.stringify({ error: "rate_limited" }), { status: 429, headers: { "Retry-After": "30" } }),
    );
    const mem = memoryTokenStore({ [A]: { accessToken: "old", refreshToken: "rt", expiresAt: EXPIRED } });
    const core = createTokenCore(mem.store);
    const t0 = Date.now();
    // Lane 8054: since 8024-4 a transient failure rejects instead of answering null.
    await expect(core.getValidAccessToken(A)).rejects.toMatchObject({ terminal: false });
    // The row is kept (transient): correct.
    expect(mem.rows.get(A)?.refreshToken).toBe("rt");
    // Spotify asked for 30 s; every call after the first landed within ~1 s of it.
    const elapsed = Date.now() - t0;
    console.log(`[8024-1] token calls=${calls.length} within ${elapsed} ms (Retry-After 30 s)`);
    // A second request right after (the next now-playing poll) tries again too.
    await core.getValidAccessToken(A).catch(() => null);
    console.log(`[8024-1] after a second request: token calls=${calls.length}`);
    expect(calls.length).toBe(1);
  });

  // Lane 8054's edges of the fix.
  it("a Retry-After no longer than the backoff keeps the 300/600 ms retries", async () => {
    const calls = tokenEndpoint(() => new Response("{}", { status: 429, headers: { "Retry-After": "0" } }));
    const mem = memoryTokenStore({ [A]: { accessToken: "old", refreshToken: "rt", expiresAt: EXPIRED } });
    const core = createTokenCore(mem.store);
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    const pending = core.getValidAccessToken(A).catch(() => null);
    await vi.advanceTimersByTimeAsync(900);
    await pending;
    expect(calls.length).toBe(3);
  });

  it("the hold lifts once Retry-After has passed", async () => {
    vi.useFakeTimers();
    let limited = true;
    const calls = tokenEndpoint(() =>
      limited
        ? new Response("{}", { status: 429, headers: { "Retry-After": "30" } })
        : Response.json({ access_token: "at-new", expires_in: 3600 }),
    );
    const mem = memoryTokenStore({ [A]: { accessToken: "old", refreshToken: "rt", expiresAt: EXPIRED } });
    const core = createTokenCore(mem.store);
    await core.getValidAccessToken(A).catch(() => null);
    limited = false;
    vi.advanceTimersByTime(29_000);
    await core.getValidAccessToken(A).catch(() => null);
    expect(calls.length).toBe(1);
    vi.advanceTimersByTime(2_000);
    expect((await core.getValidAccessToken(A))?.accessToken).toBe("at-new");
    expect(calls.length).toBe(2);
  });
});
