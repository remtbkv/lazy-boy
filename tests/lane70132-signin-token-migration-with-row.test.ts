// Lane 70132, finding 70119-2 (ported from lane 70119's lane70119-signin-write-failure-migration.test.ts).
// When the sign-in's token write fails, the jwt callback keeps the new tokens in the cookie and
// says "the migration path below moves them to the DB on a later request once it's back". The
// migration ran only when the store had NO row, and a re-sign-in normally finds the previous
// grant's row still there, so the new grant never reached the store. It now also moves when the
// cookie's grant is newer than the row (a larger expiresAt).
//
// The guard matters because the app never rewrites the cookie after sign-in (every auth() call
// is the no-argument form, whose Set-Cookie next-auth drops), so the same cookie tokens come
// back on every request. Once a refresh has rotated the row they are stale and must not be
// written back. The cases below therefore present the ORIGINAL cookie again, as the browser does.
//
// Real: src/lib/auth.ts's jwt callback, the token core. Captured: the config auth.ts hands NextAuth
// (next-auth's default export is stubbed to record it). Stubbed: the Phase 1 token store (an
// in-memory row whose set fails on demand and counts its writes). No fetch runs: every stored
// token is fresh.
import { describe, expect, it, vi } from "vitest";

type Row = { accessToken: string; refreshToken: string; expiresAt: number };
const state = vi.hoisted(() => ({
  row: null as Row | null,
  setFails: false,
  writes: 0,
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
      return state.row ? { ...state.row } : null;
    },
    async set(_uid: string, t: Row) {
      if (state.setFails) throw new Error("store write failed (stub)");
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
  throw new Error("no network in this test");
});

await import("@/lib/auth");
type Jwt = (p: { token: Record<string, unknown>; account?: unknown }) => Promise<Record<string, unknown> | null>;
const jwt = state.cfg!.callbacks.jwt as Jwt;
const inAnHour = () => Math.floor(Date.now() / 1000) + 3600;

/** A sign-in whose token write fails: returns the cookie it leaves, holding at-NEW / rt-NEW. */
async function failedSignIn(): Promise<Record<string, unknown>> {
  state.setFails = true;
  const cookie = await jwt({ token: {}, account: { access_token: "at-NEW", refresh_token: "rt-NEW", expires_at: inAnHour() } });
  expect(cookie?.accessToken).toBe("at-NEW");
  state.setFails = false; // the store is back
  state.writes = 0;
  return { ...cookie! };
}

describe("a sign-in whose token write failed (70119-2)", () => {
  it("control: with no row in the store, the cookie's tokens move to the store on the next request", async () => {
    state.row = null;
    const cookie = await failedSignIn();
    const next = await jwt({ token: { ...cookie } });
    expect(storedRow()?.accessToken).toBe("at-NEW");
    expect(state.writes).toBe(1);
    expect(next?.accessToken).toBeUndefined();
  });

  it("with the previous grant's row still stored, the new sign-in's tokens reach the store on the next request", async () => {
    // The previous grant was last minted five minutes before this sign-in.
    state.row = { accessToken: "at-OLD", refreshToken: "rt-OLD", expiresAt: inAnHour() - 300 };
    const cookie = await failedSignIn();
    const next = await jwt({ token: { ...cookie } });
    console.log(
      `[70119-2] after the store is back: store row access=${state.row?.accessToken} refresh=${state.row?.refreshToken}; ` +
        `writes=${state.writes}`,
    );
    expect(state.row?.accessToken).toBe("at-NEW");
    expect(state.row?.refreshToken).toBe("rt-NEW");
    expect(state.writes).toBe(1);
    expect(next?.refreshToken).toBeUndefined();
    // The browser presents the same cookie again: the row already holds its grant, no second write.
    await jwt({ token: { ...cookie } });
    expect(state.writes).toBe(1);
  });

  it("control: once a refresh has rotated the row, the cookie's stale tokens are not written back", async () => {
    state.row = { accessToken: "at-OLD", refreshToken: "rt-OLD", expiresAt: inAnHour() - 300 };
    const cookie = await failedSignIn();
    await jwt({ token: { ...cookie } });
    // A later refresh rotated the migrated grant (minted after the sign-in).
    state.row = { accessToken: "at-R", refreshToken: "rt-R", expiresAt: inAnHour() + 1200 };
    state.writes = 0;
    await jwt({ token: { ...cookie } });
    expect(state.row).toEqual({ accessToken: "at-R", refreshToken: "rt-R", expiresAt: expect.any(Number) });
    expect(state.writes).toBe(0);
  });

  it("control: a normal signed-in request (no tokens in the cookie) makes no store write", async () => {
    state.row = { accessToken: "at-OLD", refreshToken: "rt-OLD", expiresAt: inAnHour() };
    state.setFails = false;
    state.writes = 0;
    const signedIn = await jwt({ token: {}, account: { access_token: "at-A", refresh_token: "rt-A", expires_at: inAnHour() } });
    expect(signedIn?.accessToken).toBeUndefined();
    state.writes = 0;
    const next = await jwt({ token: { ...signedIn! } });
    expect(next?.uid).toBe(signedIn?.uid);
    expect(state.row?.refreshToken).toBe("rt-A");
    expect(state.writes).toBe(0);
  });
});
