// Findings 8137-1 and 8137-2 (lane 8153, rows from lane 8137's review of 37edb7b and 8722039).
// The Retry-After hold is per user, capped at 30 min, and taken for any Retry-After longer than
// the next 300 ms step; getValidAccessToken answers null only for no row or a dead grant.
// Real token core over the harness's memory store and a scripted token endpoint. No store, no Spotify.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTokenCore, RefreshError, type TokenStore } from "@/lib/token-core";
import { A, B, EXPIRED, memoryTokenStore } from "./isolation/harness";

beforeEach(() => {
  process.env.SPOTIFY_CLIENT_ID = "cid";
  process.env.SPOTIFY_CLIENT_SECRET = "csecret";
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

// The endpoint answers per refresh token: answer(rt) decides.
function tokenEndpoint(answer: (rt: string) => Response) {
  const calls: string[] = [];
  vi.stubGlobal("fetch", async (_input: RequestInfo | URL, init?: RequestInit) => {
    const rt = new URLSearchParams(String(init?.body ?? "")).get("refresh_token") ?? "";
    calls.push(rt);
    return answer(rt);
  });
  return calls;
}
const limited = (s: string) => new Response("{}", { status: 429, headers: { "Retry-After": s } });
const ok = (at: string) => Response.json({ access_token: at, expires_in: 3600 });

describe("37edb7b: the Retry-After hold", () => {
  it("is per user: A held, B still refreshes", async () => {
    const calls = tokenEndpoint((rt) => (rt === "rtA" ? limited("30") : ok("at-B")));
    const mem = memoryTokenStore({
      [A]: { accessToken: "oldA", refreshToken: "rtA", expiresAt: EXPIRED },
      [B]: { accessToken: "oldB", refreshToken: "rtB", expiresAt: EXPIRED },
    });
    const core = createTokenCore(mem.store);
    await expect(core.getValidAccessToken(A)).rejects.toMatchObject({ terminal: false });
    expect((await core.getValidAccessToken(B))?.accessToken).toBe("at-B");
    console.log(`[8137 per-user] calls=${JSON.stringify(calls)}`);
    expect(calls).toEqual(["rtA", "rtB"]);
  });

  it("is per instance: a second core over the same store still calls the endpoint", async () => {
    const calls = tokenEndpoint(() => limited("30"));
    const mem = memoryTokenStore({ [A]: { accessToken: "old", refreshToken: "rtA", expiresAt: EXPIRED } });
    const one = createTokenCore(mem.store);
    const two = createTokenCore(mem.store);
    await one.getValidAccessToken(A).catch(() => null);
    await two.getValidAccessToken(A).catch(() => null);
    await one.getValidAccessToken(A).catch(() => null);
    console.log(`[8137 per-instance] calls=${calls.length}`);
    expect(calls.length).toBe(2);
  });

  it("a second request during the hold: transient RefreshError, no token call, row kept", async () => {
    const calls = tokenEndpoint(() => limited("30"));
    const mem = memoryTokenStore({ [A]: { accessToken: "old", refreshToken: "rtA", expiresAt: EXPIRED } });
    const core = createTokenCore(mem.store);
    await core.getValidAccessToken(A).catch(() => null);
    const e = await core.getValidAccessToken(A).then(
      () => null,
      (x: unknown) => x,
    );
    const r = e as RefreshError;
    console.log(
      `[8137 second request] ${r?.name} terminal=${r?.terminal} msg="${r?.message}" retryAfterMs=${r?.retryAfterMs} calls=${calls.length}`,
    );
    expect(e).toBeInstanceOf(RefreshError);
    expect(r.terminal).toBe(false);
    expect(r.retryAfterMs).toBeGreaterThan(0);
    expect(r.retryAfterMs).toBeLessThanOrEqual(30_000);
    expect(calls.length).toBe(1);
    expect(mem.rows.get(A)?.refreshToken).toBe("rtA");
  });

  it("a token another instance published during the hold is served (the stored read comes first)", async () => {
    const calls = tokenEndpoint(() => limited("30"));
    const mem = memoryTokenStore({ [A]: { accessToken: "old", refreshToken: "rtA", expiresAt: EXPIRED } });
    const core = createTokenCore(mem.store);
    await core.getValidAccessToken(A).catch(() => null);
    mem.rows.set(A, { accessToken: "at-other", refreshToken: "rtA2", expiresAt: Math.floor(Date.now() / 1000) + 3600 });
    expect((await core.getValidAccessToken(A))?.accessToken).toBe("at-other");
    expect(calls.length).toBe(1);
  });

  it("caps a long Retry-After at 30 min", async () => {
    vi.useFakeTimers();
    let lim = true;
    const calls = tokenEndpoint(() => (lim ? limited("7200") : ok("at-new")));
    const mem = memoryTokenStore({ [A]: { accessToken: "old", refreshToken: "rtA", expiresAt: EXPIRED } });
    const core = createTokenCore(mem.store);
    const e = (await core.getValidAccessToken(A).then(
      () => null,
      (x: unknown) => x,
    )) as RefreshError;
    console.log(`[8137 cap] retryAfterMs=${e?.retryAfterMs}`);
    expect(e.retryAfterMs).toBe(30 * 60 * 1000);
    lim = false;
    vi.advanceTimersByTime(30 * 60 * 1000 + 1000);
    expect((await core.getValidAccessToken(A))?.accessToken).toBe("at-new");
    expect(calls.length).toBe(2);
  });

  it("a Retry-After of 1 s (longer than the 300 ms step) ends the refresh after one call", async () => {
    const calls = tokenEndpoint(() => limited("1"));
    const mem = memoryTokenStore({ [A]: { accessToken: "old", refreshToken: "rtA", expiresAt: EXPIRED } });
    const core = createTokenCore(mem.store);
    const e = (await core.getValidAccessToken(A).then(
      () => null,
      (x: unknown) => x,
    )) as RefreshError;
    console.log(`[8137 1s] calls=${calls.length} retryAfterMs=${e?.retryAfterMs}`);
    expect(calls.length).toBe(1);
    expect(e.retryAfterMs).toBe(1000);
  });
});

describe("8722039: null only for no row or a dead grant", () => {
  it("a refresh that lands but whose store write fails rejects, and the row is kept", async () => {
    tokenEndpoint(() => ok("at-new"));
    const mem = memoryTokenStore({ [A]: { accessToken: "old", refreshToken: "rtA", expiresAt: EXPIRED } });
    const failingSet: TokenStore = {
      ...mem.store,
      update: async () => { // lane 71710: production writes a refresh through update
        throw new Error("store write failed");
      },
    };
    const core = createTokenCore(failingSet);
    const out = await core.getValidAccessToken(A).then(
      (t) => (t === null ? "null" : "token"),
      (x: unknown) => `rejects: ${String(x)}`,
    );
    console.log(`[8137 store-write] getValidAccessToken -> ${out}; row kept=${mem.rows.has(A)}`);
    expect(out).toBe("rejects: Error: store write failed");
    expect(mem.rows.get(A)?.refreshToken).toBe("rtA");
  });

  it("a failed lock read rejects instead of answering null", async () => {
    tokenEndpoint(() => ok("at-new"));
    const mem = memoryTokenStore({ [A]: { accessToken: "old", refreshToken: "rtA", expiresAt: EXPIRED } });
    const core = createTokenCore({
      ...mem.store,
      lock: async () => {
        throw new Error("lock read failed");
      },
    });
    await expect(core.getValidAccessToken(A)).rejects.toThrow("lock read failed");
    expect(mem.rows.has(A)).toBe(true);
  });
});
