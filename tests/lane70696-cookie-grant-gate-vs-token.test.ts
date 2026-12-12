// Lane 70696 (copied unchanged from lane 70646's red test; line numbers below are auth.ts at
// dc3bc172, before the fix), finding 70646-1. A sign-in whose token write failed leaves the grant in the cookie
// (src/lib/auth.ts:233-240). While the store keeps refusing writes, the next request's migration
// write fails too (:294-296 "keep cookie tokens; a later request migrates them"), but `stored` is
// already the cookie's grant, so the jwt callback leaves no `error` and the gate ALLOWS the session.
// The request-scoped token box still holds the null row read at :256 (publishTokens runs only after
// a landed write, :290), so getSpotify in the same request reads no token and redirect("/login")s
// (src/lib/session.ts:19-21), and /login, seeing a session without `error`, sends it to /home
// (login/page.tsx:14). The gate's verdict (the cookie's grant) and the token the request can use
// (the box) disagree: a guard that checks a proxy.
//
// Harness: the real auth.ts jwt and session callbacks, token core, session gate and getSpotify;
// next-auth's default export stubbed to capture the config (as tests/lane70273 does); the Phase 1
// token store stubbed as an in-memory row whose writes can be made to fail; next/navigation's
// redirect throws a marker. React's cache() is a pass-through outside a request, so it is mocked
// with a per-"request" memo (newRequest() starts one), which is what Next gives a real request.
import { describe, expect, it, vi } from "vitest";

type Row = { accessToken: string; refreshToken: string; expiresAt: number };
const state = vi.hoisted(() => ({
  row: null as Row | null,
  setFails: false,
  memos: [] as Map<string, unknown>[],
  cfg: null as null | { callbacks: Record<string, (...a: unknown[]) => Promise<unknown>> },
}));

vi.mock("react", async (orig) => {
  const real = (await orig()) as Record<string, unknown>;
  return {
    ...real,
    cache: <A extends unknown[], R>(fn: (...a: A) => R) => {
      const memo = new Map<string, unknown>();
      state.memos.push(memo);
      return (...a: A): R => {
        const k = JSON.stringify(a);
        if (!memo.has(k)) memo.set(k, fn(...a));
        return memo.get(k) as R;
      };
    },
  };
});
vi.mock("next-auth", () => ({
  default: (cfg: typeof state.cfg) => {
    state.cfg = cfg;
    return { handlers: {}, signIn: async () => {}, signOut: async () => {}, auth: async () => null };
  },
  customFetch: Symbol("customFetch"),
}));
vi.mock("next/navigation", () => ({
  redirect: (to: string) => {
    throw new Error(`REDIRECT:${to}`);
  },
}));
vi.mock("@/lib/token-store-owner", () => ({
  ownerTokenStore: () => ({
    async get() {
      return state.row ? { ...state.row } : null;
    },
    async set(_uid: string, t: Row, fromRefreshToken?: string | null) {
      if (state.setFails) throw new Error("store write failed (stub)");
      if (fromRefreshToken === null && state.row) return;
      if (typeof fromRefreshToken === "string" && state.row?.refreshToken !== fromRefreshToken) return;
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
  throw new Error("no network in this test");
});

const { readSpotifyAccessToken } = await import("@/lib/auth");
const { getSpotify } = await import("@/lib/session");
const { gateFromSession } = await import("@/lib/session-gate");
const { mintUid } = await import("@/lib/identity");

type Jwt = (p: { token: Record<string, unknown>; account?: unknown }) => Promise<Record<string, unknown> | null>;
type SessionCb = (p: { session: Record<string, unknown>; token: Record<string, unknown> }) => Promise<Record<string, unknown>>;
const jwt = state.cfg!.callbacks.jwt as Jwt;
const sessionCb = state.cfg!.callbacks.session as SessionCb;
const uid = mintUid(process.env.OWNER_UID as string);
const now = () => Math.floor(Date.now() / 1000);

/** A new request: every cache() box starts empty, as on a new server request. */
function newRequest() {
  for (const m of state.memos) m.clear();
}

/** One request's auth(): the jwt callback, then the session callback, as Auth.js runs them. */
async function authRequest(cookie: Record<string, unknown>) {
  const token = await jwt({ token: { ...cookie } });
  if (!token) return null;
  return sessionCb({ session: { user: {}, expires: "" }, token });
}

/** A sign-in whose token write fails: the grant stays in the cookie (auth.ts:233-240). */
async function failedSignIn(): Promise<Record<string, unknown>> {
  newRequest();
  state.row = null;
  state.setFails = true;
  const cookie = await jwt({
    token: {},
    account: { access_token: "at-NEW", refresh_token: "rt-NEW", expires_at: now() + 3600 },
  });
  expect(cookie?.accessToken).toBe("at-NEW");
  return { ...cookie! };
}

describe("70646-1: the gate allows a cookie grant the same request's token read cannot see", () => {
  it("writes still failing: the gate allows, and getSpotify in that request does not send it to /login", async () => {
    const cookie = await failedSignIn();
    newRequest(); // the next page load; the store still refuses writes
    const session = await authRequest(cookie);
    const verdict = gateFromSession(session as never);
    const token = await readSpotifyAccessToken(uid);
    let redirectedTo = "none";
    try {
      await getSpotify(uid, "page");
    } catch (e) {
      redirectedTo = String((e as Error).message);
    }
    console.log(
      `[70646-1] gate=${verdict.kind} session.error=${String(session?.error)} token=${token?.accessToken ?? "undefined"} getSpotify=${redirectedTo}`,
    );
    expect(verdict.kind).toBe("allowed");
    expect(token?.accessToken).toBe("at-NEW");
    expect(redirectedTo).toBe("none");
  });

  it("control: the store is back on the next request, the grant is migrated and read", async () => {
    const cookie = await failedSignIn();
    state.setFails = false;
    newRequest();
    const session = await authRequest(cookie);
    expect(gateFromSession(session as never).kind).toBe("allowed");
    expect((await readSpotifyAccessToken(uid))?.accessToken).toBe("at-NEW");
    expect(state.row?.refreshToken).toBe("rt-NEW");
  });

  it("control: no row and no cookie grant is a dead grant (/reconnect), never allowed", async () => {
    newRequest();
    state.row = null;
    state.setFails = false;
    const session = await authRequest({ uid: process.env.OWNER_UID, ep: 0, auth_time: now() });
    const verdict = gateFromSession(session as never);
    expect(verdict).toEqual({ kind: "refused", deadGrant: true });
  });
});
