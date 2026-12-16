// Lane 71007, findings 70967-1 and 70967-2 (lane 70967's tests, copied in with the fix): the
// fixed-seed cases lane 70967's seeded sweep shrank to, and a hand-scripted version of each.
// 70967-1 is fixed by a store-side compare in TokenStore.clear; 70967-2 by clearing against the
// refresh token the failed call sent (RefreshError.attemptedRefreshToken).
// Both are about clearTokensIfStale (src/lib/token-core.ts),
// whose stated rule is "Only clear when what's stored is still the exact token we just failed
// with; otherwise someone else won the race, so keep theirs" and "A FRESH stored access token
// vetoes the clear". Real token core, memory store, scripted token endpoint. The last describe
// runs db.ts's clearSpotifyTokens and ownerTokenStore on tests/setup.ts's throwaway SQLite file.
// No Spotify.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTokenCore, type TokenStore } from "@/lib/token-core";
import { ownerTokenStore } from "@/lib/token-store-owner";
import { A, EXPIRED, FAR, memoryTokenStore } from "./isolation/harness";
import { check, runCase, type Case } from "./lane71007-token-clear-sim";
import { ownerStore, ownerUid } from "./owner-store";

// For the jwt-callback case at the end: auth.ts's module-level core is built on ownerTokenStore
// while `stub.on` is set (only during that test's import of auth.ts), so it gets an in-memory row
// that makes the store's compare-and-set and conditional clear. Every other call gets the real
// store. next-auth's default export is stubbed to record the config, as lane70268's test does.
type Row = { accessToken: string; refreshToken: string; expiresAt: number };
const stub = vi.hoisted(() => {
  const s = {
    on: false,
    row: null as Row | null,
    cfg: null as null | { callbacks: Record<string, (...a: unknown[]) => Promise<unknown>> },
    store: {
      async get() {
        return s.row ? { ...s.row } : null;
      },
      async set(_uid: string, t: Row, fromRefreshToken?: string | null) {
        if (fromRefreshToken === null && s.row) return;
        if (typeof fromRefreshToken === "string" && s.row?.refreshToken !== fromRefreshToken) return;
        s.row = { accessToken: t.accessToken, refreshToken: t.refreshToken, expiresAt: t.expiresAt };
      },
      async clear(_uid: string, ifRefreshToken?: string, freshAfterS?: number) {
        if (ifRefreshToken !== undefined && (!s.row || s.row.refreshToken !== ifRefreshToken || s.row.expiresAt > (freshAfterS ?? 0))) return;
        s.row = null;
      },
      async lock() {
        return "l";
      },
      async unlock() {},
    },
  };
  return s;
});
vi.mock("next-auth", () => ({
  default: (cfg: typeof stub.cfg) => {
    stub.cfg = cfg;
    return { handlers: {}, signIn: async () => {}, signOut: async () => {}, auth: async () => null };
  },
  customFetch: Symbol("customFetch"),
}));
vi.mock("@/lib/token-store-owner", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/token-store-owner")>();
  return {
    ownerTokenStore: (owner: () => string | null) => (stub.on ? stub.store : real.ownerTokenStore(owner)),
  };
});

beforeEach(() => {
  process.env.SPOTIFY_CLIENT_ID = "cid";
  process.env.SPOTIFY_CLIENT_SECRET = "csecret";
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function tokenEndpoint(answer: (rt: string) => Response | Promise<Response>) {
  const calls: string[] = [];
  vi.stubGlobal("fetch", async (_input: RequestInfo | URL, init?: RequestInit) => {
    const rt = new URLSearchParams(String(init?.body ?? "")).get("refresh_token") ?? "";
    calls.push(rt);
    return answer(rt);
  });
  return calls;
}
const invalidGrant = () => Response.json({ error: "invalid_grant" }, { status: 400 });
const tick = () => new Promise<void>((r) => setImmediate(r));

describe("70967-1: a write that lands between clearTokensIfStale's read and its delete is deleted", () => {
  it("fixed seed 20261215 case #258 (shrunk): a sign-in during the dead grant's clear keeps its row", async () => {
    const c: Case = {
      uids: 2, insts: 1, rows: ["expired", "none"],
      ops: [
        { at: 16000, inst: 0, uid: 0, kind: "signin" },
        { at: 0, inst: 0, uid: 0, kind: "get" },
        { at: 0, inst: 0, uid: 0, kind: "get" },
      ],
      answers: ["grant"], sched: 1350330624,
    };
    const v = check(await runCase(c)).violations.filter((x) => x.prop === "P4");
    console.log(`[70967-1 sim] ${JSON.stringify(v)}`);
    expect(v).toEqual([]);
  });

  it("hand case: a sign-in committed before the clear's DELETE survives the clear", async () => {
    tokenEndpoint(() => invalidGrant());
    const mem = memoryTokenStore({ [A]: { accessToken: "old", refreshToken: "rt-dead", expiresAt: EXPIRED } });
    let core!: ReturnType<typeof createTokenCore>;
    const store: TokenStore = {
      ...mem.store,
      // clearTokensIfStale has read the dead row and decided to clear; the user's new sign-in
      // (auth.ts:225, a plain upsert) commits before the DELETE reaches the store.
      // The delete's condition (the refresh token that failed and a freshness bound, 70967-1) is
      // honored here, as db.ts's clearSpotifyTokens honors it.
      async clear(uid, ...cond: unknown[]) {
        await core.setTokens(A, { uid: A, accessToken: "at-signin", refreshToken: "rt-signin", expiresAt: FAR });
        const [ifRt, freshAfterS] = cond as [string | undefined, number | undefined];
        const row = mem.rows.get(uid);
        if (ifRt !== undefined && (!row || row.refreshToken !== ifRt || row.expiresAt > freshAfterS!)) return;
        return mem.store.clear(uid);
      },
    };
    core = createTokenCore(store);
    const got = await core.getValidAccessToken(A);
    console.log(`[70967-1 hand] got=${JSON.stringify(got)} row=${JSON.stringify(mem.rows.get(A) ?? null)}`);
    expect(mem.rows.get(A)?.accessToken).toBe("at-signin");
  });
});

describe("70967-2: a caller that joins another's in-flight refresh clears its own, untried grant", () => {
  it("fixed seed 70967 case #662 (shrunk): the clear only deletes a row on a refresh token the endpoint refused", async () => {
    const c: Case = {
      uids: 2, insts: 1, rows: ["expired", "none"],
      ops: [
        { at: 0, inst: 0, uid: 0, kind: "jwtCookie", cookie: "newer" },
        { at: 31000, inst: 0, uid: 0, kind: "jwtCookie", cookie: "older" },
        { at: 5, inst: 0, uid: 0, kind: "get" },
        { at: 0, inst: 0, uid: 0, kind: "get" },
      ],
      answers: ["grant"], sched: 2338834303,
    };
    const v = check(await runCase(c)).violations.filter((x) => x.prop === "P4");
    console.log(`[70967-2 sim] ${JSON.stringify(v)}`);
    expect(v).toEqual([]);
  });

  it("hand case: getValidAccessToken on a row whose grant was never sent keeps the row", async () => {
    let release!: () => void;
    const answered = new Promise<void>((r) => (release = r));
    const calls = tokenEndpoint(async () => {
      await answered;
      return invalidGrant();
    });
    const mem = memoryTokenStore({ [A]: { accessToken: "old", refreshToken: "rt0", expiresAt: EXPIRED } });
    const core = createTokenCore(mem.store);
    const first = core.getValidAccessToken(A).catch((e: unknown) => e);
    for (let i = 0; i < 50 && calls.length === 0; i++) await tick();
    // While rt0's refresh is out, the jwt callback migrates the cookie's grant over the row
    // (auth.ts:268-288: newer than the expired row, so it moves, by CAS on rt0). It is past its
    // access token's expiry but its refresh token is live.
    await core.setRefreshedTokens(A, { uid: A, accessToken: "ck-at", refreshToken: "rt-cookie", expiresAt: EXPIRED + 500 }, "rt0");
    // The next request reads that row, finds it expired, and joins rt0's refresh in flight.
    const second = core.getValidAccessToken(A).catch((e: unknown) => e);
    for (let i = 0; i < 20; i++) await tick();
    release();
    const [g1, g2] = await Promise.all([first, second]);
    console.log(`[70967-2 hand] calls=${JSON.stringify(calls)} first=${JSON.stringify(g1)} second=${JSON.stringify(g2)} row=${JSON.stringify(mem.rows.get(A) ?? null)}`);
    expect(calls).toEqual(["rt0"]); // rt-cookie never reached the endpoint
    expect(mem.rows.get(A)?.refreshToken).toBe("rt-cookie");
  });
});

describe("70967-1 on the real store: clearSpotifyTokens' compare", () => {
  const T = 2_000_000_000; // an expiresAt, epoch seconds
  const row = { accessToken: "at1", refreshToken: "rt1", expiresAt: T };

  it("deletes only a row on the named refresh token whose expiresAt is at or before the bound; bare deletes any", async () => {
    const store = ownerStore();
    const left: Record<string, string | null> = {};
    const attempt = async (name: string, ...args: [string?, number?]) => {
      await store.clearSpotifyTokens();
      await store.setSpotifyTokens(row);
      await store.clearSpotifyTokens(...args);
      left[name] = (await store.getSpotifyTokens())?.refreshToken ?? null;
    };
    await attempt("other refresh token", "rt-other", T + 100);
    await attempt("fresh: expiresAt after the bound", "rt1", T - 1);
    await attempt("bound equal to expiresAt", "rt1", T);
    await attempt("bound after expiresAt", "rt1", T + 100);
    await attempt("bare (logout)");
    console.log(`[70967-1 sql] ${JSON.stringify(left)}`);
    expect(left).toEqual({
      "other refresh token": "rt1",
      "fresh: expiresAt after the bound": "rt1",
      "bound equal to expiresAt": null,
      "bound after expiresAt": null,
      "bare (logout)": null,
    });
  });

  it("through ownerTokenStore: a sign-in committed before the clear's DELETE survives it", async () => {
    tokenEndpoint(() => invalidGrant());
    const uid = ownerUid();
    const db = ownerStore();
    await db.clearSpotifyTokens();
    await db.setSpotifyTokens({ accessToken: "old", refreshToken: "rt-dead", expiresAt: Math.floor(Date.now() / 1000) - 10 });
    const owner = ownerTokenStore(() => uid);
    const store: TokenStore = {
      ...owner,
      async clear(u, ...cond) {
        await db.setSpotifyTokens({ accessToken: "at-signin", refreshToken: "rt-signin", expiresAt: FAR });
        return owner.clear(u, ...cond);
      },
    };
    const got = await createTokenCore(store).getValidAccessToken(uid);
    const left = await db.getSpotifyTokens();
    console.log(`[70967-1 owner] got=${got?.accessToken ?? null} row=${left?.accessToken ?? null}`);
    expect(left?.accessToken).toBe("at-signin");
    expect(got?.accessToken).toBe("at-signin");
    await db.clearSpotifyTokens();
  });
});

describe("70967-2 through auth.ts's jwt callback", () => {
  it("a request that migrates its cookie grant and joins rt0's refresh keeps that grant when rt0 is refused", async () => {
    stub.on = true;
    try {
      await import("@/lib/auth");
    } finally {
      stub.on = false;
    }
    type Jwt = (p: { token: Record<string, unknown> }) => Promise<Record<string, unknown> | null>;
    const jwt = stub.cfg!.callbacks.jwt as Jwt;
    const nowS = Math.floor(Date.now() / 1000);
    const cookie = { uid: process.env.OWNER_UID!, ep: 0, auth_time: nowS - 60 };
    let release!: () => void;
    const answered = new Promise<void>((r) => (release = r));
    const calls = tokenEndpoint(async () => {
      await answered;
      return invalidGrant();
    });
    stub.row = { accessToken: "at0", refreshToken: "rt0", expiresAt: nowS - 100 };
    // The first request refreshes the row's rt0; the endpoint holds its answer.
    const first = jwt({ token: { ...cookie } });
    for (let i = 0; i < 50 && calls.length === 0; i++) await tick();
    // The second carries a cookie grant newer than the row (auth.ts's migration): it moves in by
    // compare-and-set on rt0, is itself past expiry, and its refresh joins rt0's in flight.
    const second = jwt({ token: { ...cookie, accessToken: "ck-at", refreshToken: "rt-cookie", expiresAt: nowS - 50 } });
    for (let i = 0; i < 20; i++) await tick();
    release();
    const [t1, t2] = await Promise.all([first, second]);
    console.log(`[70967-2 jwt] calls=${JSON.stringify(calls)} row=${JSON.stringify(stub.row)} e1=${String(t1?.error)} e2=${String(t2?.error)}`);
    expect(calls).toEqual(["rt0"]); // rt-cookie never reached the endpoint
    expect(stub.row?.refreshToken).toBe("rt-cookie");
  });
});
