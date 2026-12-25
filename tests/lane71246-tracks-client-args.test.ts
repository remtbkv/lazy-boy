// Lane 71246, finding 71246-2. /api/playlists/[id]/tracks builds its Spotify client at route.ts:22
// `spotifyClient(user.uid, accessToken, false, "playlist-resync")`, and every test that imports the
// route mocks spotifyClient without reading its arguments, so two of them are unpinned:
// - patient `false`: src/lib/spotify/client.ts:11-13 "Interactive paths (opening a playlist, walking
//   the queue to save it, now-playing) must FAIL FAST and let the UI degrade — never hang for
//   minutes"; this route is opening a playlist's freshness check, and its 429 answer (:40-42) only
//   reaches the client if the client fails fast. Mutant t6 (`true`: 12 retries, waits up to 30 s
//   each) passes every test.
// - source "playlist-resync": /usage's "spotify calls" table is "by source" and src/app/(app)/usage/
//   page.tsx:376 says "Every call is tagged with its caller (api_log.source)"; mutant t7
//   ("library-scan-bg") files every detail-page header read under the library scan and passes.
// Mocks as in tests/lane70162-playlist-tracks-route-pins.test.ts, with the client's arguments kept.
// Landed by lane 71288 for finding 71246-2.
import { beforeEach, expect, it, vi } from "vitest";
import { pageUserHeader } from "@/lib/user-storage";

const state = vi.hoisted(() => ({ clients: [] as unknown[][] }));

vi.mock("@/lib/require-user", () => ({ requireRouteUser: async () => ({ uid: "aaaaaaaaaaaa" }) }));
vi.mock("@/lib/auth", () => ({ spotifyAccessTokenFor: async () => ({ uid: "aaaaaaaaaaaa", accessToken: "tok" }) }));
vi.mock("@/lib/spotify", () => ({
  SpotifyError: class SpotifyError extends Error {},
  spotifyClient: (...args: unknown[]) => {
    state.clients.push(args);
    return {
      playlist: async (id: string) => ({ id, name: "P", snapshot: "s1" }),
      playlistTracks: async () => [],
    };
  },
}));
vi.mock("@/lib/db", () => ({
  forUser: () => ({ storePlaylistTracks: async () => false }),
}));

const { POST } = await import("@/app/api/playlists/[id]/tracks/route");

beforeEach(() => {
  state.clients = [];
});

it("71246-2: the freshness check's Spotify client is the user's, fails fast and is tagged playlist-resync", async () => {
  const res = await POST(
    new Request("http://127.0.0.1:3000/api/playlists/p1/tracks", { method: "POST", headers: pageUserHeader("aaaaaaaaaaaa"), body: JSON.stringify({ snapshot: "s0" }) }),
    { params: Promise.resolve({ id: "p1" }) },
  );
  expect(res.status).toBe(200);
  expect(state.clients).toEqual([["aaaaaaaaaaaa", { uid: "aaaaaaaaaaaa", accessToken: "tok" }, false, "playlist-resync"]]);
});
