// Lane 71750, 71735 row 3 (finding 6): `/api/now-playing?fresh=1` skipped the memo with no per-user
// limit, so a stuck tab or a script sent one /me/player call per request into the window every user
// shares. Now ten fresh calls a minute per user reach Spotify; past that the memo answers.
import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ calls: 0 }));

vi.mock("@/lib/auth", () => ({
  auth: async () => ({ user: {}, uid: "aaaaaaaaaaaa", admin: true }),
  spotifyAccessTokenFor: async () => "tok",
}));
vi.mock("@/lib/spotify", () => ({
  SpotifyError: class SpotifyError extends Error {},
  spotifyCooldownMs: () => 0,
  spotifyClient: () => ({
    currentlyPlaying: async () => {
      state.calls++;
      return null;
    },
    contextName: async () => null,
  }),
}));
vi.mock("@/lib/db", () => ({
  forUser: () => ({ getContextName: async () => undefined, recordContexts: async () => {} }),
}));

const { GET } = await import("@/app/api/now-playing/route");
const { clearNowPlayingMemo } = await import("@/lib/now-playing-memo");
const { clearUserBuckets } = await import("@/lib/user-bucket");

const fresh = () => GET(new Request("http://127.0.0.1:3000/api/now-playing?fresh=1"));
const T0 = Date.UTC(2026, 11, 19, 6, 0);

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(T0);
  clearNowPlayingMemo();
  clearUserBuckets();
  state.calls = 0;
});

describe("/api/now-playing?fresh=1 per-user limit (71735 row 3)", () => {
  it("ten fresh calls in a minute each reach Spotify; the eleventh makes no Spotify call and the memo answers", async () => {
    for (let i = 0; i < 10; i++) {
      const r = await fresh();
      expect(r.status).toBe(200);
    }
    expect(state.calls).toBe(10);
    const r = await fresh();
    expect(r.status).toBe(200);
    expect((await r.json()).playing).toBeNull();
    expect(state.calls).toBe(10);
  });

  it("past the limit with no memo left, it reads Spotify once as a plain poll would, and the memo covers the next", async () => {
    for (let i = 0; i < 10; i++) await fresh();
    vi.setSystemTime(T0 + 6_000); // the 5 s memo has lapsed, the minute has not
    await fresh();
    expect(state.calls).toBe(11);
    await fresh();
    expect(state.calls).toBe(11);
  });

  it("a new minute gives ten fresh calls again", async () => {
    for (let i = 0; i < 11; i++) await fresh();
    expect(state.calls).toBe(10);
    vi.setSystemTime(T0 + 60_000);
    await fresh();
    expect(state.calls).toBe(11);
  });
});
