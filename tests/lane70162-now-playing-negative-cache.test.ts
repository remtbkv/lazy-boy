// Lane 70162 (hand mutants over src/app/api/): /api/now-playing resolves a playback context's
// name once and caches it; a context cached as dead (`null`: a known 403/404, a friend's playlist
// in dev mode) "deliberately falls through with no name and no Spotify call: re-hitting it every
// 6s poll is what the negative cache exists to prevent" (src/app/api/now-playing/route.ts:65-67;
// audit 2026-08-19 T2.14, ~1,200 forbidden calls an hour). Red on mutant M52 (`else if (cached ===
// undefined)` widened to `else`): every poll asks Spotify again. Stubs as in
// tests/now-playing-route.test.ts.
import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  cached: null as string | null | undefined,
  contextNameCalls: 0,
  recorded: [] as unknown[],
}));

vi.mock("@/lib/auth", () => ({
  auth: async () => ({ user: {}, uid: "aaaaaaaaaaaa", admin: true }),
  spotifyAccessTokenFor: async () => "tok",
}));
vi.mock("@/lib/spotify", () => ({
  SpotifyError: class SpotifyError extends Error {},
  spotifyCooldownMs: () => 0,
  spotifyClient: () => ({
    currentlyPlaying: async () => ({
      track: { id: "t1", name: "Song" },
      isPlaying: true,
      progressMs: 60_000,
      durationMs: 200_000,
      context: { type: "playlist", uri: "spotify:playlist:dead" },
    }),
    contextName: async () => {
      state.contextNameCalls++;
      return null; // still forbidden
    },
  }),
}));
vi.mock("@/lib/db", () => ({
  forUser: () => ({
    getContextName: async () => state.cached,
    recordContexts: async (rows: unknown[]) => {
      state.recorded.push(...rows);
    },
  }),
}));

const { GET } = await import("@/app/api/now-playing/route");
const { clearNowPlayingMemo } = await import("@/lib/now-playing-memo");
// Production's per-user 5 s answer memo (Phase 4a) would replay one case's answer to the next.
beforeEach(() => clearNowPlayingMemo());

describe("/api/now-playing negative context cache (lane 70162, M52)", () => {
  beforeEach(() => {
    state.contextNameCalls = 0;
    state.recorded = [];
  });

  it("a context cached as dead costs no Spotify call and no write, poll after poll", async () => {
    state.cached = null;
    for (let i = 0; i < 3; i++) {
      const res = await GET();
      expect(res.status).toBe(200);
      expect((await res.json()).playing.context).toBe(null);
    }
    expect({ contextNameCalls: state.contextNameCalls, writes: state.recorded.length }).toEqual({ contextNameCalls: 0, writes: 0 });
  });

  it("control: a never-cached context is resolved once and its failure cached", async () => {
    state.cached = undefined;
    await GET();
    expect({ contextNameCalls: state.contextNameCalls, recorded: state.recorded }).toEqual({
      contextNameCalls: 1,
      recorded: [{ uri: "spotify:playlist:dead", name: null, type: "playlist" }],
    });
  });
});
