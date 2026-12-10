// Lane 70268, finding 70157-4 (ported from lane 70157's lane70157-auth-callback-gaps.test.ts, without
// its A05 and A13 cases, which the authz suites hold, and its A08 case, which lane70132's suite holds).
// Four branches of src/lib/auth.ts's callbacks had no test: each one-line mutant passed the full suite.
// - jwt, the request-path refresh: an expired stored token is refreshed (`isFresh(stored)`, A09).
// - jwt, the transient/terminal split: a 503 refresh keeps the row and the session; only a dead grant
//   (invalid_grant) clears the row and marks the session (`e instanceof RefreshError && e.terminal`, A11).
// - jwt, the failed token read: the cookie is kept as it is, no throw (`return t;`, A14).
// - signIn: the not-registered profile goes to /login?error=SpotifyNotRegistered (A03).
//
// Real: src/lib/auth.ts's signIn and jwt callbacks, the token core, identity.ts. Captured: the config
// auth.ts hands NextAuth (next-auth's default export is stubbed to record it, as
// lane70184-migration-compare-and-set.test.ts does). Stubbed: the Phase 1 token store (an in-memory
// row; its get fails on demand) and fetch (the token endpoint, scripted per test).
import { beforeEach, describe, expect, it, vi } from "vitest";

type Row = { accessToken: string; refreshToken: string; expiresAt: number };
const state = vi.hoisted(() => ({
  row: null as Row | null,
  getFails: false,
  answers: [] as Response[],
  fetches: 0,
  cfg: null as null | { callbacks: Record<string, (...a: unknown[]) => Promise<unknown>> },
}));

vi.mock("next-auth", () => ({
  default: (cfg: typeof state.cfg) => {
    state.cfg = cfg;
    return { handlers: {}, signIn: async () => {}, signOut: async () => {}, auth: async () => null };
  },
  customFetch: Symbol("customFetch"),
}));
vi.mock("@/lib/token-store-owner", () => ({
  ownerTokenStore: () => ({
    async get() {
      if (state.getFails) throw new Error("store read failed (stub)");
      return state.row ? { ...state.row } : null;
    },
    async set(_uid: string, t: Row, fromRefreshToken?: string) {
      if (fromRefreshToken !== undefined && state.row?.refreshToken !== fromRefreshToken) return;
      state.row = { accessToken: t.accessToken, refreshToken: t.refreshToken, expiresAt: t.expiresAt };
    },
    async clear() {
      state.row = null;
    },
    async lock() {
      return "l";
    },
    async unlock() {},
  }),
}));
vi.stubGlobal("fetch", async () => {
  state.fetches++;
  const r = state.answers.shift();
  if (!r) throw new Error("no scripted answer");
  return r;
});

process.env.SPOTIFY_CLIENT_ID = "cid";
process.env.SPOTIFY_CLIENT_SECRET = "csecret";
await import("@/lib/auth");
const { SPOTIFY_NOT_REGISTERED } = await import("@/lib/spotify/userinfo");
type Jwt = (p: { token: Record<string, unknown>; account?: unknown }) => Promise<Record<string, unknown> | null>;
const jwt = state.cfg!.callbacks.jwt as Jwt;
const signIn = state.cfg!.callbacks.signIn as (p: { profile?: { id?: string } }) => Promise<unknown>;
const OWNER = process.env.OWNER_UID!;
const nowS = () => Math.floor(Date.now() / 1000);
const cookie = () => ({ uid: OWNER, ep: 0, auth_time: nowS() - 60 });

beforeEach(() => {
  state.row = null;
  state.getFails = false;
  state.answers = [];
  state.fetches = 0;
});

describe("jwt callback, a signed-in request (70157-4)", () => {
  it("control: a fresh stored token is served with no token call and no error", async () => {
    state.row = { accessToken: "at", refreshToken: "rt", expiresAt: nowS() + 3600 };
    const t = await jwt({ token: { ...cookie(), error: "RefreshAccessTokenError" } });
    expect(state.fetches).toBe(0);
    expect(state.row?.accessToken).toBe("at");
    expect(t?.error).toBeUndefined();
  });

  it("A09: an expired stored token is refreshed on the request path", async () => {
    state.row = { accessToken: "at-old", refreshToken: "rt", expiresAt: nowS() - 10 };
    state.answers = [Response.json({ access_token: "at-new", expires_in: 3600 })];
    const t = await jwt({ token: cookie() });
    console.log(`[70268 A09] fetches=${state.fetches} row=${state.row?.accessToken} error=${String(t?.error)}`);
    expect(state.fetches).toBe(1);
    expect(state.row?.accessToken).toBe("at-new");
    expect(t?.error).toBeUndefined();
  });

  it("A11: a transient refresh failure (three 503s) keeps the row and the session", async () => {
    state.row = { accessToken: "at-old", refreshToken: "rt", expiresAt: nowS() - 10 };
    state.answers = [new Response("{}", { status: 503 }), new Response("{}", { status: 503 }), new Response("{}", { status: 503 })];
    const t = await jwt({ token: cookie() });
    console.log(`[70268 A11] fetches=${state.fetches} row=${JSON.stringify(state.row)} error=${String(t?.error)}`);
    expect(state.row?.refreshToken).toBe("rt");
    expect(t?.error).toBeUndefined();
  });

  it("the split's terminal side: a dead grant (invalid_grant) clears the row and marks the session", async () => {
    state.row = { accessToken: "at-old", refreshToken: "rt", expiresAt: nowS() - 10 };
    state.answers = [Response.json({ error: "invalid_grant" }, { status: 400 })];
    const t = await jwt({ token: cookie() });
    expect(state.row).toBeNull();
    expect(t?.error).toBe("RefreshAccessTokenError");
  });

  it("A14: a failed token read keeps the cookie as it is (no throw, no sign-out)", async () => {
    state.getFails = true;
    const c = cookie();
    const t = await jwt({ token: { ...c } }).catch((e) => `threw: ${String(e)}`);
    console.log(`[70268 A14] ${JSON.stringify(t)}`);
    expect(t).toEqual(c);
  });
});

describe("signIn callback (70157-4)", () => {
  it("control: the owner's own profile is let through", async () => {
    process.env.SPOTIFY_OWNER_ID = "rem-spotify-id";
    try {
      expect(await signIn({ profile: { id: "rem-spotify-id" } })).toBe(true);
    } finally {
      delete process.env.SPOTIFY_OWNER_ID;
    }
  });

  it("A03: an account off the dev-mode allowlist lands on /login?error=SpotifyNotRegistered", async () => {
    process.env.SPOTIFY_OWNER_ID = "rem-spotify-id";
    try {
      const r = await signIn({ profile: { id: SPOTIFY_NOT_REGISTERED } });
      console.log(`[70268 A03] ${JSON.stringify(r)}`);
      expect(r).toBe("/login?error=SpotifyNotRegistered");
    } finally {
      delete process.env.SPOTIFY_OWNER_ID;
    }
  });
});
