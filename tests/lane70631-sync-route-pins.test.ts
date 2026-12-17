// Lane 70631 (hand mutants over the request routes): what /api/sync promises after its gate and no
// test held. Stubs as in tests/lane70162-sync-route-pins.test.ts.
// - 70631-8 (mutant SY1): a POST without a usable tzoffset cookie writes no offset
//   (src/app/api/sync/route.ts:35-36 `Number(...)` then `if (Number.isFinite(tzRaw))`). Without
//   the check, `Number(undefined)` is NaN and setUserTzOffset(NaN) writes "NaN" over the stored
//   offset, which parseTzOffset (src/lib/db.ts) reads back as null, so the Home payload's day
//   buckets fall back to HOME_TZ until a POST with the cookie comes.
// - 70631-9 (mutant SY4): the harvest's Spotify client is the gated user's fail-fast one,
//   labeled "onload-sync" (:45), the label /usage's Spotify-calls table splits the open tab's
//   calls from the cron's "cron-sync" by.
import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  tzCookie: undefined as string | undefined,
  tzWrites: [] as number[],
  clientArgs: [] as unknown[][],
}));

vi.mock("@/lib/auth", () => ({
  auth: async () => ({ user: {}, uid: "aaaaaaaaaaaa", admin: true }),
  spotifyAccessTokenFor: async () => "tok",
}));
vi.mock("@/lib/spotify", () => ({
  SpotifyError: class SpotifyError extends Error {},
  spotifyCooldownMs: () => 0,
  spotifyClient: (...args: unknown[]) => {
    state.clientArgs.push(args);
    return {};
  },
}));
vi.mock("@/lib/db", () => ({
  getBudgetMode: async () => "normal",
  forUser: () => ({
    setUserTzOffset: async (m: number) => {
      state.tzWrites.push(m);
    },
    getLastSync: async () => null,
    ledgerSyncCall: async () => {},
    acquireLock: async () => "owner",
  }),
}));
vi.mock("next/headers", () => ({
  cookies: async () => ({ get: (n: string) => (n === "tzoffset" && state.tzCookie !== undefined ? { value: state.tzCookie } : undefined) }),
}));
vi.mock("@/lib/sync/history", () => ({
  syncRecentPlays: async () => ({ added: 1 }),
}));

const { POST: sync } = await import("@/app/api/sync/route");
const settle = () => new Promise((r) => setTimeout(r, 0));

describe("/api/sync pins (lane 70631)", () => {
  beforeEach(() => {
    state.tzCookie = undefined;
    state.tzWrites = [];
    state.clientArgs = [];
  });

  it("70631-8 (SY1): no tzoffset cookie, or one that is not a number, writes no offset", async () => {
    for (const v of [undefined, "abc", "300"]) {
      state.tzCookie = v;
      expect((await sync()).status).toBe(200);
    }
    await settle();
    expect(state.tzWrites).toEqual([300]);
  });

  it("70631-9 (SY4): the harvest's client is the gated user's fail-fast one, labeled onload-sync", async () => {
    expect((await sync()).status).toBe(200);
    expect(state.clientArgs).toEqual([["aaaaaaaaaaaa", "tok", false, "onload-sync"]]);
  });
});
