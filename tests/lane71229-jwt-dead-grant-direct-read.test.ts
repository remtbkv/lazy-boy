// Lane 71229 kill test: after a dead grant's clear, the jwt callback re-reads the store directly.
// src/lib/auth.ts:323-325 "DIRECT read: it has to see the post-clear state, which the request box
// can't (it still holds the token we just failed with). Publishing the result is what keeps the
// session callback from handing out that dead token."
// In vitest, react's cache() has no request scope and is a pass-through, so the token box is a
// fresh read on every call and `const after = await readTokensShared(uid);` in place of
// `core.getStored(uid)` passes the 127 files that reach auth.ts. Here cache() memoizes for the
// test (one request), as it does inside a real request, and the mutant then keeps the session
// alive on the deleted grant: no RefreshAccessTokenError, and getSpotify's read gets the dead token.
// Real: auth.ts's jwt callback, the token core, identity.ts. Stubbed: next-auth's default export
// (records the config, as lane70268's test does), the Phase 1 token store (an in-memory row with
// db.ts's conditional delete), fetch (the token endpoint answers invalid_grant).
// Finding 71229-4 (QUEUE.md), landed by lane 71270.
import { describe, expect, it, vi } from "vitest";

type Row = { accessToken: string; refreshToken: string; expiresAt: number };
const st = vi.hoisted(() => ({
  row: null as Row | null,
  cfg: null as null | { callbacks: Record<string, (...a: unknown[]) => Promise<unknown>> },
}));

vi.mock("react", async (importOriginal) => {
  const real = await importOriginal<typeof import("react")>();
  // One request for the whole file: memoize per argument list, as React does per request.
  const cache = <A extends unknown[], R>(fn: (...a: A) => R) => {
    const memo = new Map<string, R>();
    return (...a: A): R => {
      const k = JSON.stringify(a);
      if (!memo.has(k)) memo.set(k, fn(...a));
      return memo.get(k)!;
    };
  };
  return { ...real, cache };
});
vi.mock("next-auth", () => ({
  default: (cfg: typeof st.cfg) => {
    st.cfg = cfg;
    return { handlers: {}, signIn: async () => {}, signOut: async () => {}, auth: async () => null };
  },
  customFetch: Symbol("customFetch"),
}));
vi.mock("@/lib/token-store-owner", () => ({
  ownerTokenStore: () => ({
    async get() {
      return st.row ? { ...st.row } : null;
    },
    async set(_uid: string, t: Row, fromRefreshToken?: string | null) {
      if (fromRefreshToken === null && st.row) return;
      if (typeof fromRefreshToken === "string" && st.row?.refreshToken !== fromRefreshToken) return;
      st.row = { accessToken: t.accessToken, refreshToken: t.refreshToken, expiresAt: t.expiresAt };
    },
    async clear(_uid: string, ifRefreshToken?: string, freshAfterS?: number) {
      if (ifRefreshToken !== undefined && (!st.row || st.row.refreshToken !== ifRefreshToken || st.row.expiresAt > (freshAfterS ?? 0))) return;
      st.row = null;
    },
    async lock() {
      return "l";
    },
    async unlock() {},
  }),
}));
vi.stubGlobal("fetch", async () => Response.json({ error: "invalid_grant" }, { status: 400 }));

process.env.SPOTIFY_CLIENT_ID = "cid";
process.env.SPOTIFY_CLIENT_SECRET = "csecret";
const auth = await import("@/lib/auth");
type Jwt = (p: { token: Record<string, unknown> }) => Promise<Record<string, unknown> | null>;
const jwt = st.cfg!.callbacks.jwt as Jwt;

describe("71229: the jwt callback's post-clear read is direct", () => {
  it("a dead grant inside one request: the row is cleared, the cookie is marked, and the box answers no token", async () => {
    const nowS = Math.floor(Date.now() / 1000);
    st.row = { accessToken: "at-dead", refreshToken: "rt-dead", expiresAt: nowS - 100 };
    const t = await jwt({ token: { uid: process.env.OWNER_UID!, ep: 0, auth_time: nowS - 60 } });
    const { mintUid } = await import("@/lib/identity");
    const boxed = await auth.readSpotifyAccessToken(mintUid(process.env.OWNER_UID!));
    console.log(`[71229 direct] error=${String(t?.error)} row=${JSON.stringify(st.row)} box=${JSON.stringify(boxed ?? null)}`);
    expect(st.row).toBeNull();
    expect(t?.error).toBe("RefreshAccessTokenError");
    expect(boxed).toBeUndefined();
  });
});
