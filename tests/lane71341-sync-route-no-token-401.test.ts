// Lane 71399, finding 71341-1: /api/sync answers 401 when the gated user's token read gives nothing (no token
// row, or a failed read, which spotifyAccessTokenFor turns into undefined, src/lib/auth.ts:122). Pins
// src/app/api/sync/route.ts:29 `return Response.json({ ok: false, error: "unauthorized" }, { status: 401 });`
// under the guard at :28. Red on lane 71341's mutant 11 (:29 dropped), which takes the onload-sync claim and
// runs the sync with no token. Stubs as in tests/lane70162-sync-route-pins.test.ts.
import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  token: undefined as string | undefined,
  locks: [] as string[],
  syncs: 0,
}));

vi.mock("@/lib/auth", () => ({
  auth: async () => ({ user: {}, uid: "aaaaaaaaaaaa", admin: true }),
  spotifyAccessTokenFor: async () => state.token,
}));
vi.mock("@/lib/spotify", () => ({
  SpotifyError: class SpotifyError extends Error {},
  spotifyCooldownMs: () => 0,
  spotifyClient: () => ({}),
}));
vi.mock("@/lib/db", () => ({
  getBudgetMode: async () => "normal",
  forUser: () => ({
    setUserTzOffset: async () => {},
    getLastSync: async () => null,
    ledgerSyncCall: async () => {},
    acquireLock: async (name: string) => {
      state.locks.push(name);
      return "owner";
    },
  }),
}));
vi.mock("next/headers", () => ({
  cookies: async () => ({ get: () => undefined }),
}));
vi.mock("@/lib/sync/history", () => ({
  syncRecentPlays: async () => {
    state.syncs += 1;
    return { added: 1 };
  },
}));

const { POST: sync } = await import("@/app/api/sync/route");

describe("/api/sync with no Spotify token (lane 71399, finding 71341-1)", () => {
  beforeEach(() => {
    state.token = undefined;
    state.locks = [];
    state.syncs = 0;
  });

  it("answers 401 unauthorized, takes no claim and runs no sync", async () => {
    const res = await sync();
    expect({ status: res.status, body: await res.json() }).toEqual({
      status: 401,
      body: { ok: false, error: "unauthorized" },
    });
    expect(state.locks).toEqual([]);
    expect(state.syncs).toBe(0);
  });

  it("control: with a token the same harness claims and syncs", async () => {
    state.token = "tok";
    const res = await sync();
    expect(res.status).toBe(200);
    expect(state.locks).toEqual(["onload-sync"]);
    expect(state.syncs).toBe(1);
  });
});
