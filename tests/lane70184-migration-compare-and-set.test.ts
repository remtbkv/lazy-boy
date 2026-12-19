// Lane 70184, finding 70165-1 (ported from lane 70165's lane70165-migration-overwrites-newer-row.test.ts).
// The jwt callback's cookie-token migration (70119-2, 6e41c57) decides "the cookie's grant is newer
// than the row" on the row it READ, then wrote with a plain upsert. A grant that reached the row
// between that read and that write was overwritten: request B migrated the same cookie and a refresh
// rotated it, then request A's late write put the cookie's already-used refresh token back. When a
// row was read, the write is now the refresh's compare-and-set on that row's refresh token, and the
// callback carries on with what the store holds after it (read back, then published).
//
// Real: src/lib/auth.ts's jwt callback, the token core. Captured: the config auth.ts hands NextAuth
// (next-auth's default export is stubbed to record it). Stubbed: the Phase 1 token store, an
// in-memory row whose set honors fromRefreshToken as db.ts's UPDATE ... WHERE refreshToken = ? does,
// records each write's fromRefreshToken, and runs a hook after a read has captured its answer (what
// lands in the store before this request's write). fetch is counted and always fails.
import { describe, expect, it, vi } from "vitest";

type Row = { accessToken: string; refreshToken: string; expiresAt: number };
const state = vi.hoisted(() => ({
  row: null as Row | null,
  setFails: false,
  writes: 0,
  froms: [] as (string | null | undefined)[],
  fetches: 0,
  afterRead: null as null | (() => void),
  cfg: null as null | { callbacks: Record<string, (...a: unknown[]) => Promise<unknown>> },
}));
// The store's row as a test reads it after a sign-in: a direct read of state.row keeps TypeScript's
// narrowing from the test's own `state.row = null`, which jwt() changes behind its back.
const storedRow = (): Row | null => state.row;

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
      const snap = state.row ? { ...state.row } : null;
      const hook = state.afterRead;
      state.afterRead = null;
      hook?.();
      return snap;
    },
    async set(_uid: string, t: Row, fromRefreshToken?: string | null) {
      if (state.setFails) throw new Error("store write failed (stub)");
      state.froms.push(fromRefreshToken);
      // null: insert-if-absent (the no-row migration, lane 70273, 70190-1).
      if (fromRefreshToken === null && state.row) return;
      if (typeof fromRefreshToken === "string" && state.row?.refreshToken !== fromRefreshToken) return;
      state.writes++;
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
  throw new Error("no network in this test");
});

await import("@/lib/auth");
type Jwt = (p: { token: Record<string, unknown>; account?: unknown }) => Promise<Record<string, unknown> | null>;
const jwt = state.cfg!.callbacks.jwt as Jwt;
const now = () => Math.floor(Date.now() / 1000);

/** A sign-in whose token write fails: returns the cookie it leaves, holding at-NEW / rt-NEW. */
async function failedSignIn(expiresAt: number): Promise<Record<string, unknown>> {
  state.setFails = true;
  const cookie = await jwt({ token: {}, account: { access_token: "at-NEW", refresh_token: "rt-NEW", expires_at: expiresAt } });
  expect(cookie?.accessToken).toBe("at-NEW");
  state.setFails = false; // the store is back
  state.writes = 0;
  state.froms = [];
  state.fetches = 0;
  state.afterRead = null;
  return { ...cookie! };
}

describe("70165-1: the migration's write is a compare-and-set on the row it read", () => {
  it("a grant that lands between the migration's read and its write is not overwritten", async () => {
    state.row = { accessToken: "at-OLD", refreshToken: "rt-OLD", expiresAt: now() + 3300 };
    const cookie = await failedSignIn(now() + 3600);
    // Request B, in the window after A's read: migrated rt-NEW, and a refresh rotated it to rt-R.
    state.afterRead = () => {
      state.row = { accessToken: "at-R", refreshToken: "rt-R", expiresAt: now() + 4800 };
    };
    await jwt({ token: { ...cookie } });
    console.log(`[70165-1] row after A's write: refresh=${state.row?.refreshToken} writes=${state.writes}`);
    expect(state.row?.refreshToken).toBe("rt-R");
    expect(state.writes).toBe(0);
    expect(state.froms).toEqual(["rt-OLD"]);
  });

  it("with the cookie's grant expired, A carries on with the store's rotated grant and makes no token call", async () => {
    // The store came back over an hour after the failed sign-in: the cookie's grant is expired,
    // still newer than the previous grant's row.
    state.row = { accessToken: "at-OLD", refreshToken: "rt-OLD", expiresAt: now() - 4000 };
    const cookie = await failedSignIn(now() - 300);
    state.afterRead = () => {
      state.row = { accessToken: "at-R", refreshToken: "rt-R", expiresAt: now() + 3600 };
    };
    const next = await jwt({ token: { ...cookie } });
    console.log(`[70165-1 expired] row=${state.row?.refreshToken} fetches=${state.fetches} error=${String(next?.error)}`);
    expect(state.row?.refreshToken).toBe("rt-R");
    expect(state.fetches).toBe(0);
    expect(next?.error).toBeUndefined();
  });

  it("a logout's delete between the read and the write stays deleted, and the request is signed out", async () => {
    state.row = { accessToken: "at-OLD", refreshToken: "rt-OLD", expiresAt: now() + 3300 };
    const cookie = await failedSignIn(now() + 3600);
    state.afterRead = () => {
      state.row = null;
    };
    const next = await jwt({ token: { ...cookie } });
    console.log(`[70165-1 logout] row=${JSON.stringify(state.row)} error=${String(next?.error)}`);
    expect(state.row).toBeNull();
    expect(next?.error).toBe("RefreshAccessTokenError");
  });

  it("control: with no concurrent write, the cookie's newer grant still replaces the previous grant's row", async () => {
    state.row = { accessToken: "at-OLD", refreshToken: "rt-OLD", expiresAt: now() + 3300 };
    const cookie = await failedSignIn(now() + 3600);
    const next = await jwt({ token: { ...cookie } });
    expect(state.row?.refreshToken).toBe("rt-NEW");
    expect(state.writes).toBe(1);
    expect(next?.refreshToken).toBeUndefined();
    expect(next?.error).toBeUndefined();
  });

  it("control: with no row, the cookie's grant is written insert-if-absent (70190-1)", async () => {
    state.row = null;
    const cookie = await failedSignIn(now() + 3600);
    const next = await jwt({ token: { ...cookie } });
    expect(storedRow()?.refreshToken).toBe("rt-NEW");
    expect(state.writes).toBe(1);
    expect(state.froms).toEqual([null]);
    expect(next?.refreshToken).toBeUndefined();
  });
});
