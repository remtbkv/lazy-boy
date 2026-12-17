// Lane 71087 fixed-seed cases, shrunk from lane 71087's lane71087-sync-route-sim.test.ts. Mocks as in
// tests/lane70162-sync-route-pins.test.ts; time is vi.useFakeTimers.
// - 71087-2 (P12c, seed 71087, shrunk): a tab poll under 60 s after the cron tick stamped
//   last_sync is skipped. Lane 71087 had it red against route.ts's old "Kept just under the
//   client's 2-min cadence so each real poll goes through"; the behavior is the intended one,
//   so the comment was reworded (lane 71121) and this case pins the skip.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  lastSync: null as string | null,
  syncCalls: 0,
}));

vi.mock("@/lib/require-user", () => ({ requireRouteUser: async () => ({ uid: "aaaaaaaaaaaa" }) }));
vi.mock("@/lib/auth", () => ({
  auth: async () => null,
  spotifyAccessTokenFor: async () => ({ uid: "aaaaaaaaaaaa", accessToken: "tok" }),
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
    getLastSync: async () => state.lastSync,
    ledgerSyncCall: async () => {},
  }),
}));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => undefined }) }));
vi.mock("@/lib/sync/history", () => ({
  // db.ts recordPlays stamps last_sync once Spotify's recently-played read has landed.
  syncRecentPlays: async () => {
    state.syncCalls++;
    await new Promise((r) => setTimeout(r, 1));
    state.lastSync = new Date(Date.now()).toISOString();
    return { added: 1 };
  },
}));

const { POST } = await import("@/app/api/sync/route");

describe("lane 71087 fixed-seed cases", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    vi.setSystemTime(Date.UTC(2026, 11, 17, 5, 0, 0));
    state.lastSync = null;
    state.syncCalls = 0;
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("71087-2: a poll under 60 s after the cron tick's last_sync stamp is skipped (seed 71087, shrunk)", async () => {
    state.lastSync = new Date(Date.now()).toISOString(); // the cron tick's recordPlays
    const res = POST();
    await vi.advanceTimersByTimeAsync(10);
    expect(await (await res).json()).toMatchObject({ ok: true, skipped: true });
    expect(state.syncCalls).toBe(0);
  });
});
