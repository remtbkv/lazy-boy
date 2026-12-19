// Lane 70273, finding 70190-1 (ported from lane 70190's lane70190-no-row-migration-race.test.ts).
// The jwt callback's cookie-token migration wrote with a plain upsert when its read found NO row.
// Two requests that both read no row: B migrates the cookie's grant and a refresh rotates it (row
// now rt-R); A's upsert lands after and puts the cookie's already-used rt-NEW back, so the next
// refresh gets invalid_grant and clears the row (a sign-out). The no-row write is now
// insert-if-absent (`fromRefreshToken: null`, db.ts `INSERT ... ON CONFLICT(key) DO NOTHING`),
// followed by the same read-back.
//
// The callback cases: real src/lib/auth.ts jwt callback and token core; next-auth's default export
// stubbed to capture the config; the Phase 1 token store stubbed as an in-memory row whose set
// honors fromRefreshToken as db.ts does (a string: only while the row holds it; null: only while
// there is no row) and runs a hook after a read. The store cases: the real token-store-owner.ts and
// db.ts on the throwaway SQLite file from tests/setup.ts. fetch always fails.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ownerStore, ownerUid } from "./owner-store";

type Row = { accessToken: string; refreshToken: string; expiresAt: number };
const state = vi.hoisted(() => ({
  row: null as Row | null,
  setFails: false,
  writes: 0,
  froms: [] as (string | null | undefined)[],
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
  state.afterRead = null;
  return { ...cookie! };
}

describe("70190-1: the no-row migration's write is insert-if-absent", () => {
  it("B migrates and rotates the grant after A read no row; A's late write does not put rt-NEW back", async () => {
    state.row = null; // a first sign-in whose token write failed: no previous grant's row
    const cookie = await failedSignIn(now() + 3600);
    state.afterRead = () => {
      state.row = { accessToken: "at-R", refreshToken: "rt-R", expiresAt: now() + 4800 };
    };
    const next = await jwt({ token: { ...cookie } });
    console.log(`[70190-1] row after A's write: refresh=${storedRow()?.refreshToken} writes=${state.writes}`);
    expect(storedRow()?.refreshToken).toBe("rt-R");
    expect(state.writes).toBe(0);
    expect(state.froms).toEqual([null]);
    expect(next?.error).toBeUndefined();
  });

  it("control: with no row and no concurrent write, the cookie's grant is written", async () => {
    state.row = null;
    const cookie = await failedSignIn(now() + 3600);
    const next = await jwt({ token: { ...cookie } });
    expect(storedRow()?.refreshToken).toBe("rt-NEW");
    expect(state.writes).toBe(1);
    expect(next?.refreshToken).toBeUndefined();
    expect(next?.error).toBeUndefined();
  });
});

describe("70190-1: the Phase 1 store's insert-if-absent mode (token-store-owner.ts, db.ts)", () => {
  const COOKIE = { accessToken: "at-NEW", refreshToken: "rt-NEW", expiresAt: 2_000_000_000 };
  const realStore = async () => {
    const real = await vi.importActual<typeof import("@/lib/token-store-owner")>("@/lib/token-store-owner");
    const uid = ownerUid();
    return real.ownerTokenStore(() => uid);
  };

  beforeEach(async () => {
    await ownerStore().clearSpotifyTokens();
  });

  it("a row that landed first is kept", async () => {
    await ownerStore().setSpotifyTokens({ accessToken: "at-R", refreshToken: "rt-R", expiresAt: 2_000_000_100 });
    await (await realStore()).set(ownerUid(), COOKIE, null);
    const row = await ownerStore().getSpotifyTokens();
    console.log(`[70190-1 store] row after the insert-if-absent write: refresh=${row?.refreshToken}`);
    expect(row?.refreshToken).toBe("rt-R");
  });

  it("control: with no row, the grant is inserted", async () => {
    await (await realStore()).set(ownerUid(), COOKIE, null);
    expect(await ownerStore().getSpotifyTokens()).toEqual(COOKIE);
  });
});
