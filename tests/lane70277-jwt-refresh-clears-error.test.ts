// Lane 70277, finding 70277-2 (test gap). src/lib/auth.ts jwt callback, the request-path refresh:
//   publishTokens(uid, await core.refreshShared(uid, stored.refreshToken));
//   delete t.error;
// With `delete t.error;` dropped (mutant K05), lane 70268's file, lane70184, lane70132 and the
// isolation suites stay green: lane 70268's A09 case starts from a cookie with no error. A cookie
// that carries RefreshAccessTokenError from an earlier dead grant, whose row is back (a sign-in in
// another tab) and has expired since, refreshes fine but keeps the error, so the session goes on
// telling the browser to sign in again. Green at main; red on K05. Harness: lane 70268's.
// Run: copy into a lazyboy worktree's tests/ and `npx vitest run` it.
import { beforeEach, describe, expect, it, vi } from "vitest";

type Row = { accessToken: string; refreshToken: string; expiresAt: number };
const state = vi.hoisted(() => ({
  row: null as Row | null,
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
      return state.row ? { ...state.row } : null;
    },
    async set(_uid: string, t: Row, fromRefreshToken?: string | null) {
      if (typeof fromRefreshToken === "string" && state.row?.refreshToken !== fromRefreshToken) return;
      if (fromRefreshToken === null && state.row) return;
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
type Jwt = (p: { token: Record<string, unknown>; account?: unknown }) => Promise<Record<string, unknown> | null>;
const jwt = state.cfg!.callbacks.jwt as Jwt;
const OWNER = process.env.OWNER_UID!;
const nowS = () => Math.floor(Date.now() / 1000);
const cookie = () => ({ uid: OWNER, ep: 0, auth_time: nowS() - 60 });

beforeEach(() => {
  state.row = null;
  state.answers = [];
  state.fetches = 0;
});

describe("70277-2: a successful request-path refresh clears the session's refresh error", () => {
  it("a cookie marked RefreshAccessTokenError whose expired row refreshes is no longer marked", async () => {
    state.row = { accessToken: "at-old", refreshToken: "rt", expiresAt: nowS() - 10 };
    state.answers = [Response.json({ access_token: "at-new", expires_in: 3600 })];
    const t = await jwt({ token: { ...cookie(), error: "RefreshAccessTokenError" } });
    console.log(`[70277-2] fetches=${state.fetches} row=${state.row?.accessToken} error=${String(t?.error)}`);
    expect(state.fetches).toBe(1);
    expect(state.row?.accessToken).toBe("at-new");
    expect(t?.error).toBeUndefined();
  });

  it("control: a transient failure keeps the mark the cookie already had", async () => {
    state.row = { accessToken: "at-old", refreshToken: "rt", expiresAt: nowS() - 10 };
    state.answers = [new Response("{}", { status: 503 }), new Response("{}", { status: 503 }), new Response("{}", { status: 503 })];
    const t = await jwt({ token: { ...cookie(), error: "RefreshAccessTokenError" } });
    expect(state.row?.refreshToken).toBe("rt");
    expect(t?.error).toBe("RefreshAccessTokenError");
  });
});
