// Lane 71023, finding 71023-1 (doc drift). Shrunk from the seeded sweep of /api/now-playing
// (seed 71023, case 0, one poll): Spotify's /me/player answers a loaded track with
// is_playing:false (paused). The route answers 200 with that track and isPlaying:false, which
// the app relies on (src/lib/spotify/resources.ts:273-275 "We no longer gate on
// currently_playing_type === "track" because /me/player reports it as "unknown" while paused,
// which would hide a legitimately-loaded track"; src/lib/now-playing-poll.ts:13-15 and :97 poll
// a paused track every 15 s in a visible tab (none while hidden, the economy or freeze floor of
// 30 or 60 s above it)). The route's header said otherwise (route.ts:9-10 before lane 71086:
// "Returns { playing: null } when nothing is actively playing or there's no active device"), and
// so did currentlyPlaying's doc (resources.ts:244-245 before lane 71086: "or null if nothing is
// actively playing / there is no active device"). The behavior is right; lane 71086 reworded both
// comments.
// The REAL route, Spotify service and client run against a scripted fetch; the gate, token,
// store and meter are stubbed.
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";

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

globalThis.fetch = (async () =>
  new Response(
    JSON.stringify({
      is_playing: false,
      currently_playing_type: "unknown",
      progress_ms: 1000,
      device: { is_private_session: false },
      context: null,
      item: {
        id: "t5", name: "Song t5", uri: "spotify:track:t5", type: "track", duration_ms: 200_000,
        artists: [{ name: "Artist" }], album: { name: "Album", images: [{ url: "img640" }] },
      },
    }),
    { status: 200, headers: { "content-type": "application/json" } },
  )) as typeof fetch;

const { GET } = await import("@/app/api/now-playing/route");

const root = path.resolve(__dirname, "..");
const header = (file: string, endMarker: string) => {
  const src = readFileSync(path.join(root, file), "utf8");
  return src.slice(0, src.indexOf(endMarker));
};

describe("71023-1: a paused track and the comments that describe the idle answer", () => {
  it("a paused, loaded track answers 200 with the track and isPlaying:false", async () => {
    const res = await GET();
    expect(res.status).toBe(200);
    const body = await res.json();
    expect({ id: body.playing?.track?.id, isPlaying: body.playing?.isPlaying }).toEqual({ id: "t5", isPlaying: false });
  });

  it("route.ts's header does not promise null for a paused track", () => {
    expect(header("src/app/api/now-playing/route.ts", "const reply")).not.toMatch(/nothing[\s/*]+is[\s/*]+actively[\s/*]+playing/);
  });

  it("currentlyPlaying's doc does not promise null for a paused track", () => {
    const src = readFileSync(path.join(root, "src/lib/spotify/resources.ts"), "utf8");
    const doc = src.slice(src.indexOf("// ---- player ----"), src.indexOf("async currentlyPlaying()"));
    expect(doc).not.toMatch(/nothing[\s/*]+is[\s/*]+actively[\s/*]+playing/);
  });
});
