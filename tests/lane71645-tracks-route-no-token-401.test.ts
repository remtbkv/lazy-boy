// Lane 71645, finding 71395-1 (lane 71395's seeded mutant 19), in the shape of
// tests/lane71246-tracks-client-args.test.ts. src/app/api/playlists/[id]/tracks/route.ts:15-16
// `if (!accessToken) {` / `return Response.json({ ok: false, error: "unauthorized" }, { status: 401 });`
// answers a user the gate let in but whose token read came back empty (auth.ts spotifyAccessTokenFor:
// `return readSpotifyAccessToken(uid).catch(() => undefined);`, for no token row and for a failed store
// read). With :16 deleted the route builds a Spotify client on an undefined token, and the real client's
// bearer() throws "Cannot read properties of undefined (reading 'uid')", a 500 instead of the 401.
import { beforeEach, expect, it, vi } from "vitest";
import { pageUserHeader } from "@/lib/user-storage";

const state = vi.hoisted(() => ({ clients: [] as unknown[][] }));

vi.mock("@/lib/require-user", () => ({ requireRouteUser: async () => ({ uid: "aaaaaaaaaaaa" }) }));
vi.mock("@/lib/auth", () => ({ spotifyAccessTokenFor: async () => undefined }));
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

it("71395-1: an empty token read answers 401 unauthorized and builds no Spotify client", async () => {
  const res = await POST(
    new Request("http://127.0.0.1:3000/api/playlists/p1/tracks", { method: "POST", headers: pageUserHeader("aaaaaaaaaaaa"), body: JSON.stringify({ snapshot: "s0" }) }),
    { params: Promise.resolve({ id: "p1" }) },
  );
  expect(res.status).toBe(401);
  expect(await res.json()).toEqual({ ok: false, error: "unauthorized" });
  expect(state.clients).toEqual([]);
});
