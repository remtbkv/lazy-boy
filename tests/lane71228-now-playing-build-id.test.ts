// Lane 71228, mutant R2: src/app/api/now-playing/route.ts:15 "Every 200 reply also carries this
// deployment's build id (the 503s and the 429 carry none ...)", the cheap stale-tab beacon
// now-playing-context.tsx's checkSkew(data.build, "poll") reads. Dropping `build` from reply()
// (route.ts:28) passed every test that imports the route. The REAL route, Spotify service and
// client run against a scripted fetch; the gate, token, store and meter are stubbed.
// Finding 71228-2, landed by lane 71248.
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/require-user", () => ({
  requireUser: async () => ({ kind: "allowed", gate: { uid: "aaaaaaaaaaaa", admin: true } }),
}));
vi.mock("@/lib/auth", () => ({ spotifyAccessTokenFor: async () => ({ uid: "aaaaaaaaaaaa", accessToken: "tok" }) }));
vi.mock("@/lib/budget/request-meter", () => ({ meteredBody: (s: string) => s }));
vi.mock("@/lib/after-response", () => ({ afterResponse: () => {} }));
vi.mock("@/lib/isolation", () => ({ reportIsolation: async () => {} }));
vi.mock("@/lib/db", () => ({
  forUser: () => ({ getContextName: async () => undefined, recordContexts: async () => {} }),
  getBudgetMode: async () => null,
  getApiLogSummary: async () => ({ windows: [] }),
  logSpotifyRequest: async () => {},
  setSpotifyCooldownUntil: async () => {},
}));

const player = {
  is_playing: true,
  currently_playing_type: "track",
  progress_ms: 1000,
  device: { is_private_session: false },
  context: null,
  item: {
    id: "t5", name: "Song t5", uri: "spotify:track:t5", type: "track", duration_ms: 200_000,
    artists: [{ name: "Artist" }], album: { name: "Album", images: [{ url: "img640" }] },
  },
};
let answer: "playing" | "none" = "playing";
globalThis.fetch = (async () =>
  answer === "playing"
    ? new Response(JSON.stringify(player), { status: 200, headers: { "content-type": "application/json" } })
    : new Response(null, { status: 204 })) as typeof fetch;

const saved = process.env.NEXT_PUBLIC_BUILD_ID;
process.env.NEXT_PUBLIC_BUILD_ID = "sha-71228";
afterAll(() => {
  if (saved === undefined) delete process.env.NEXT_PUBLIC_BUILD_ID;
  else process.env.NEXT_PUBLIC_BUILD_ID = saved;
});

const { GET } = await import("@/app/api/now-playing/route");
const { clearNowPlayingMemo } = await import("@/lib/now-playing-memo");
// Production's per-user 5 s answer memo (Phase 4a) would replay one case's answer to the next.
beforeEach(() => clearNowPlayingMemo());

describe("71228 R2: every 200 now-playing reply carries the build id", () => {
  it("a playing track's 200 carries build", async () => {
    answer = "playing";
    const res = await GET();
    expect(res.status).toBe(200);
    const body = await res.json();
    expect({ id: body.playing?.track?.id, build: body.build }).toEqual({ id: "t5", build: "sha-71228" });
  });

  it("the 200 null (no active device) carries build", async () => {
    answer = "none";
    const res = await GET();
    expect(res.status).toBe(200);
    const body = await res.json();
    expect({ playing: body.playing, build: body.build }).toEqual({ playing: null, build: "sha-71228" });
  });
});
