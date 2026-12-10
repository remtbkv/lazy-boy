// Lane 70162 (hand mutants over src/app/api/): /api/now-playing's signed-in body is personal (it
// names its user as `u` and carries the user's current track), like the search payloads, which are
// served `private, no-store` because "a body in the browser's HTTP cache outlives a sign-out on a
// shared computer" (src/app/api/search/library/route.ts:10-12). The route sets no Cache-Control of
// its own (route.ts:25-29, Content-Type only). No test held that: mutant M56, adding
// `Cache-Control: public, max-age=5` to every reply, passed every test that imports the route.
// This pins what HEAD answers: no header that lets any cache keep the body.
// Stubs as in tests/now-playing-route.test.ts.
import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/auth", () => ({
  auth: async () => ({ user: {}, uid: "aaaaaaaaaaaa", admin: true }),
  spotifyAccessTokenFor: async () => "tok",
}));
vi.mock("@/lib/spotify", () => ({
  SpotifyError: class SpotifyError extends Error {},
  spotifyCooldownMs: () => 0,
  spotifyClient: () => ({
    currentlyPlaying: async () => ({ track: { id: "t1", name: "Song" }, isPlaying: true, progressMs: 1, durationMs: 200_000, context: null }),
    contextName: async () => null,
  }),
}));
vi.mock("@/lib/db", () => ({
  forUser: () => ({ getContextName: async () => undefined, recordContexts: async () => {} }),
}));

const { GET } = await import("@/app/api/now-playing/route");

describe("/api/now-playing is never marked cacheable (lane 70162, M56)", () => {
  it("the signed-in answer carries no Cache-Control that allows storing it", async () => {
    const res = await GET();
    const cc = res.headers.get("cache-control");
    expect({ status: res.status, u: (await res.json()).u, storable: cc !== null && !/no-store/.test(cc) }).toEqual({
      status: 200,
      u: "aaaaaaaaaaaa",
      storable: false,
    });
  });
});
