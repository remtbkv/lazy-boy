// Findings 70157-2 and 70157-3 (lane 70267, ported from lane 70157's hand mutants over
// src/lib/token-core.ts). 70157-2: a refresh's network retry count, its result and isFresh's 60 s
// margin. 70157-3: clearTokensIfStale's fresh-row veto and coordinatedRefresh's race rules (the
// double-checks, the 30 s lease, the two waits, the store's refresh token, waitForFreshToken's
// freshness). Each case's title names the mutant (T01...T28) it fails on.
// Real token core over the isolation harness's memory store and a scripted token endpoint.
// No store, no Spotify: fetch is stubbed per test.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTokenCore, type TokenStore } from "@/lib/token-core";
import { A, EXPIRED, FAR, memoryTokenStore } from "./isolation/harness";

beforeEach(() => {
  process.env.SPOTIFY_CLIENT_ID = "cid";
  process.env.SPOTIFY_CLIENT_SECRET = "csecret";
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

// The endpoint answers per call: answer(rt, n) decides (n counts from 0).
function tokenEndpoint(answer: (rt: string, n: number) => Response | Promise<Response>) {
  const calls: string[] = [];
  vi.stubGlobal("fetch", async (_input: RequestInfo | URL, init?: RequestInit) => {
    const rt = new URLSearchParams(String(init?.body ?? "")).get("refresh_token") ?? "";
    calls.push(rt);
    return answer(rt, calls.length - 1);
  });
  return calls;
}
const ok = (at: string, extra: Record<string, unknown> = {}) => Response.json({ access_token: at, expires_in: 3600, ...extra });
const status = (s: number) => new Response("{}", { status: s });
const nowS = () => Math.floor(Date.now() / 1000);

describe("70157-2: refreshAccessToken", () => {
  it("T02: a 200 without refresh_token keeps the refresh token it was sent", async () => {
    tokenEndpoint(() => ok("at-new"));
    const mem = memoryTokenStore({ [A]: { accessToken: "old", refreshToken: "rt-keep", expiresAt: EXPIRED } });
    const core = createTokenCore(mem.store);
    await core.getValidAccessToken(A);
    console.log(`[70267 T02] row refreshToken=${JSON.stringify(mem.rows.get(A)?.refreshToken)}`);
    expect(mem.rows.get(A)?.refreshToken).toBe("rt-keep");
  });

  it("T03: the stored expiry is now + expires_in, in seconds", async () => {
    tokenEndpoint(() => ok("at-new"));
    const mem = memoryTokenStore({ [A]: { accessToken: "old", refreshToken: "rt", expiresAt: EXPIRED } });
    const core = createTokenCore(mem.store);
    await core.getValidAccessToken(A);
    const exp = mem.rows.get(A)!.expiresAt;
    console.log(`[70267 T03] expiresAt-now=${exp - nowS()}`);
    expect(exp - nowS()).toBeGreaterThanOrEqual(3598);
    expect(exp - nowS()).toBeLessThanOrEqual(3600);
  });

  it("T05: a 500 with a Retry-After longer than the backoff ends the refresh after one call, as a 429 or 503 does", async () => {
    const calls = tokenEndpoint(() => new Response("{}", { status: 500, headers: { "Retry-After": "30" } }));
    const mem = memoryTokenStore({ [A]: { accessToken: "old", refreshToken: "rt", expiresAt: EXPIRED } });
    const core = createTokenCore(mem.store);
    const err = await core.getValidAccessToken(A).catch((e) => e);
    console.log(`[70267 T05] calls=${calls.length} retryAfterMs=${err?.retryAfterMs}`);
    expect(calls.length).toBe(1);
    expect(err).toMatchObject({ terminal: false, retryAfterMs: 30_000 });
  });

  it("control: a 500 without Retry-After is retried like a 503", async () => {
    const calls = tokenEndpoint((_rt, n) => (n === 0 ? status(500) : ok("at-new")));
    const mem = memoryTokenStore({ [A]: { accessToken: "old", refreshToken: "rt", expiresAt: EXPIRED } });
    const core = createTokenCore(mem.store);
    const got = await core.getValidAccessToken(A).catch((e) => e);
    console.log(`[70267 control-500] calls=${calls.length} got=${JSON.stringify(got?.accessToken ?? String(got))}`);
    expect(got?.accessToken).toBe("at-new");
    expect(calls.length).toBe(2);
  });

  it("T07: two 503s then a 200 still refreshes (three tries)", async () => {
    const calls = tokenEndpoint((_rt, n) => (n < 2 ? status(503) : ok("at-new")));
    const mem = memoryTokenStore({ [A]: { accessToken: "old", refreshToken: "rt", expiresAt: EXPIRED } });
    const core = createTokenCore(mem.store);
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    const pending = core.getValidAccessToken(A).catch((e) => e);
    await vi.advanceTimersByTimeAsync(900);
    const got = await pending;
    console.log(`[70267 T07] calls=${calls.length} got=${JSON.stringify(got?.accessToken ?? String(got))}`);
    expect(got?.accessToken).toBe("at-new");
    expect(calls.length).toBe(3);
  });

  it("T01: a network error is retried once, then the refresh ends transient after two calls", async () => {
    const calls: number[] = [];
    vi.stubGlobal("fetch", async () => {
      calls.push(calls.length);
      throw new TypeError("fetch failed");
    });
    const mem = memoryTokenStore({ [A]: { accessToken: "old", refreshToken: "rt", expiresAt: EXPIRED } });
    const core = createTokenCore(mem.store);
    const err = await core.getValidAccessToken(A).catch((e) => e);
    console.log(`[70267 T01] calls=${calls.length} terminal=${err?.terminal}`);
    expect(calls.length).toBe(2);
    expect(err).toMatchObject({ terminal: false });
    expect(mem.rows.get(A)?.refreshToken).toBe("rt");
  });
});

describe("70157-2: isFresh, the 60 s margin", () => {
  it("T08/T09: a token with 30 s left is refreshed, not handed out", async () => {
    const calls = tokenEndpoint(() => ok("at-new"));
    const mem = memoryTokenStore({ [A]: { accessToken: "old", refreshToken: "rt", expiresAt: nowS() + 30 } });
    const core = createTokenCore(mem.store);
    const got = await core.getValidAccessToken(A);
    console.log(`[70267 T08] calls=${calls.length} got=${got?.accessToken}`);
    expect(got?.accessToken).toBe("at-new");
    expect(calls.length).toBe(1);
  });

  it("T09: a token that expired 30 s ago is refreshed", async () => {
    const calls = tokenEndpoint(() => ok("at-new"));
    const mem = memoryTokenStore({ [A]: { accessToken: "old", refreshToken: "rt", expiresAt: nowS() - 30 } });
    const core = createTokenCore(mem.store);
    const got = await core.getValidAccessToken(A);
    console.log(`[70267 T09] calls=${calls.length} got=${got?.accessToken}`);
    expect(got?.accessToken).toBe("at-new");
  });

  it("control: a token with 120 s left is handed out with no call", async () => {
    const calls = tokenEndpoint(() => ok("at-new"));
    const mem = memoryTokenStore({ [A]: { accessToken: "old", refreshToken: "rt", expiresAt: nowS() + 120 } });
    const core = createTokenCore(mem.store);
    expect((await core.getValidAccessToken(A))?.accessToken).toBe("old");
    expect(calls.length).toBe(0);
  });
});

describe("70157-3: clearTokensIfStale", () => {
  it("T13: a fresh stored token vetoes the clear even when the refresh token matches (B4)", async () => {
    const mem = memoryTokenStore({ [A]: { accessToken: "winner", refreshToken: "rt", expiresAt: FAR } });
    const core = createTokenCore(mem.store);
    await core.clearTokensIfStale(A, "rt");
    expect(mem.rows.get(A)?.accessToken).toBe("winner");
  });

  it("T14: an expired row on the refresh token that failed is cleared; a rotated one is kept", async () => {
    const mem = memoryTokenStore({ [A]: { accessToken: "x", refreshToken: "rt-dead", expiresAt: EXPIRED } });
    const core = createTokenCore(mem.store);
    await core.clearTokensIfStale(A, "rt-dead");
    expect(mem.rows.has(A)).toBe(false);
    const mem2 = memoryTokenStore({ [A]: { accessToken: "x", refreshToken: "rt-new", expiresAt: EXPIRED } });
    await createTokenCore(mem2.store).clearTokensIfStale(A, "rt-dead");
    expect(mem2.rows.get(A)?.refreshToken).toBe("rt-new");
  });
});

describe("70157-3: getValidAccessToken on a dead grant", () => {
  // Asserts only the row the clear keeps, not getValidAccessToken's answer (70157-1 is that answer).
  it("T28: invalid_grant on a refresh token another instance has already rotated past keeps the winner's row", async () => {
    const mem = memoryTokenStore({ [A]: { accessToken: "old", refreshToken: "rt-old", expiresAt: EXPIRED } });
    tokenEndpoint(() => {
      // The other instance's refresh lands while this call is out, then Spotify refuses the used token.
      mem.rows.set(A, { accessToken: "at-winner", refreshToken: "rt-new", expiresAt: FAR });
      return Response.json({ error: "invalid_grant" }, { status: 400 });
    });
    await createTokenCore(mem.store).getValidAccessToken(A);
    console.log(`[70267 T28] row=${JSON.stringify(mem.rows.get(A) ?? null)}`);
    expect(mem.rows.get(A)?.accessToken).toBe("at-winner");
  });
});

describe("70157-3: refreshShared and the lock", () => {
  it("T16: the next expiry an hour later refreshes again (the in-flight entry is dropped)", async () => {
    const calls = tokenEndpoint((_rt, n) => ok(`at-${n}`));
    const mem = memoryTokenStore({ [A]: { accessToken: "old", refreshToken: "rt", expiresAt: EXPIRED } });
    const core = createTokenCore(mem.store);
    expect((await core.getValidAccessToken(A))?.accessToken).toBe("at-0");
    mem.rows.set(A, { ...mem.rows.get(A)!, expiresAt: EXPIRED }); // an hour on
    const second = await core.getValidAccessToken(A);
    console.log(`[70267 T16] calls=${calls.length} second=${second?.accessToken}`);
    expect(second?.accessToken).toBe("at-1");
    expect(calls.length).toBe(2);
  });

  it("T17: a fresh row needs no lock: refreshShared answers it at once while another instance holds the lock", async () => {
    const calls = tokenEndpoint(() => ok("at-new"));
    const mem = memoryTokenStore({ [A]: { accessToken: "published", refreshToken: "rt2", expiresAt: FAR } });
    mem.locks.set(A, { owner: "other-instance", until: Date.now() + 30_000 });
    const core = createTokenCore(mem.store);
    const t0 = Date.now();
    const got = await core.refreshShared(A, "rt1");
    console.log(`[70267 T17] ms=${Date.now() - t0} got=${got.accessToken}`);
    expect(got.accessToken).toBe("published");
    expect(Date.now() - t0).toBeLessThan(400);
    expect(calls.length).toBe(0);
  });

  it("T18: the refresh lease is 30 s (the refresh's worst case overruns 15 s, B2)", async () => {
    tokenEndpoint(() => ok("at-new"));
    const mem = memoryTokenStore({ [A]: { accessToken: "old", refreshToken: "rt", expiresAt: EXPIRED } });
    const ttls: number[] = [];
    const store: TokenStore = { ...mem.store, lock: (uid, ttl) => (ttls.push(ttl), mem.store.lock(uid, ttl)) };
    await createTokenCore(store).getValidAccessToken(A);
    expect(ttls).toEqual([30_000]);
  });

  it("T19: a winner's write that lands between the first read and the lock is served, no second token call", async () => {
    const calls = tokenEndpoint(() => ok("at-mine"));
    const mem = memoryTokenStore({ [A]: { accessToken: "old", refreshToken: "rt1", expiresAt: EXPIRED } });
    // The other instance publishes as this one takes the lock.
    const store: TokenStore = {
      ...mem.store,
      async lock(uid, ttl) {
        mem.rows.set(A, { accessToken: "at-winner", refreshToken: "rt2", expiresAt: FAR });
        return mem.store.lock(uid, ttl);
      },
    };
    const got = await createTokenCore(store).refreshShared(A, "rt1");
    console.log(`[70267 T19] calls=${calls.length} got=${got.accessToken}`);
    expect(got.accessToken).toBe("at-winner");
    expect(calls.length).toBe(0);
  });

  it("T20: under the lock the refresh sends the STORE's refresh token, not the caller's older one", async () => {
    const calls = tokenEndpoint((rt) => (rt === "rt2" ? ok("at-new") : Response.json({ error: "invalid_grant" }, { status: 400 })));
    const mem = memoryTokenStore({ [A]: { accessToken: "old", refreshToken: "rt2", expiresAt: EXPIRED } });
    const got = await createTokenCore(mem.store).refreshShared(A, "rt1").catch((e) => e);
    console.log(`[70267 T20] calls=${JSON.stringify(calls)} row=${JSON.stringify(mem.rows.get(A) ?? null)}`);
    expect(calls).toEqual(["rt2"]);
    expect(got?.accessToken).toBe("at-new");
  });

  it("T22: the lock is released after a refresh, and after a failed one", async () => {
    tokenEndpoint((_rt, n) => (n < 3 ? status(503) : ok("at-new")));
    const mem = memoryTokenStore({ [A]: { accessToken: "old", refreshToken: "rt", expiresAt: EXPIRED } });
    const core = createTokenCore(mem.store);
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    const failed = core.getValidAccessToken(A).catch(() => null); // three 503s: transient
    await vi.advanceTimersByTimeAsync(900);
    await failed;
    console.log(`[70267 T22] locks after failed refresh=${mem.locks.size}`);
    expect(mem.locks.size).toBe(0);
    // The user's next request, a second later, refreshes at once instead of waiting out a lease.
    const t0 = Date.now();
    expect((await core.getValidAccessToken(A))?.accessToken).toBe("at-new");
    expect(Date.now() - t0).toBeLessThan(2_000);
    expect(mem.locks.size).toBe(0);
  });

  it("T23/T24: with the lock held by a stalled holder, the last resort waits out the 30 s lease and uses the store's refresh token", async () => {
    vi.useFakeTimers();
    const calls = tokenEndpoint((rt) => ok(`at:${rt}`));
    const mem = memoryTokenStore({ [A]: { accessToken: "old", refreshToken: "rt-store", expiresAt: EXPIRED } });
    mem.locks.set(A, { owner: "stalled", until: Date.now() + 30_000 });
    const core = createTokenCore(mem.store);
    const p = core.refreshShared(A, "rt-caller");
    p.catch(() => {});
    await vi.advanceTimersByTimeAsync(20_000);
    const at20 = calls.length;
    await vi.advanceTimersByTimeAsync(20_000);
    const got = await p;
    console.log(`[70267 T23] calls by 20 s=${at20}; calls=${JSON.stringify(calls)} got=${got.accessToken}`);
    expect(at20).toBe(0);
    expect(calls).toEqual(["rt-store"]);
  });

  it("T25: a lock loser does not take an EXPIRED row as the winner's publish", async () => {
    vi.useFakeTimers();
    const calls = tokenEndpoint((rt) => ok(`at:${rt}`));
    const mem = memoryTokenStore({ [A]: { accessToken: "old", refreshToken: "rt", expiresAt: EXPIRED } });
    mem.locks.set(A, { owner: "holder", until: Date.now() + 30_000 });
    const core = createTokenCore(mem.store);
    let got: { accessToken: string } | null = null;
    const p = core.refreshShared(A, "rt").then((t) => (got = t));
    p.catch(() => {});
    await vi.advanceTimersByTimeAsync(1_000);
    console.log(`[70267 T25] after 1 s: got=${JSON.stringify(got)}`);
    expect(got).toBeNull(); // still waiting for a fresh token
    mem.rows.set(A, { accessToken: "at-winner", refreshToken: "rt2", expiresAt: FAR });
    await vi.advanceTimersByTimeAsync(1_000);
    await p;
    expect(got!.accessToken).toBe("at-winner");
    expect(calls.length).toBe(0);
  });
});
