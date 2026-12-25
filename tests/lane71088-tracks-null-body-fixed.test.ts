// Lane 71088, finding 71088-1 (fixed-seed case, shrunk from seeds 71088, 20261217 and 0xc0ffee of
// lane71088-tracks-props.test.ts). A request body of the JSON literal `null` carries no client
// snapshot, and CLAUDE.md:53 says the freshness check "re-pages its tracks into the DB unless the
// client's snapshot_id and Spotify's match (no snapshot from either side re-pages)"; route.ts:20
// turns a body that does not parse into `{}` for that reason. `null` parsed, so route.ts:21 read
// `body.snapshot` off null and the route answered 500 "Cannot read properties of null (reading
// 'snapshot')" without reading the header. Red at HEAD 804ec543, green since 005680c8 (route.ts:20
// `?? {}`). Mocks as lane 70162's pins.
import { beforeEach, expect, it, vi } from "vitest";
import { pageUserHeader } from "@/lib/user-storage";

const state = vi.hoisted(() => ({ playlist: 0, pages: 0, stored: [] as unknown[] }));

vi.mock("@/lib/require-user", () => ({ requireRouteUser: async () => ({ uid: "aaaaaaaaaaaa" }) }));
vi.mock("@/lib/auth", () => ({ spotifyAccessTokenFor: async () => ({ uid: "aaaaaaaaaaaa", accessToken: "tok" }) }));
vi.mock("@/lib/spotify", () => ({
  SpotifyError: class SpotifyError extends Error {},
  spotifyClient: () => ({
    playlist: async (id: string) => {
      state.playlist++;
      return { id, name: "P", snapshot: "s1" };
    },
    playlistTracks: async () => {
      state.pages++;
      return [];
    },
  }),
}));
vi.mock("@/lib/db", () => ({
  forUser: () => ({
    storePlaylistTracks: async (...a: unknown[]) => {
      state.stored.push(a);
      return false;
    },
  }),
}));

const { POST } = await import("@/app/api/playlists/[id]/tracks/route");

// state is one object for the whole file: every case counts from zero, so the cases pass in any order (71213-1).
beforeEach(() => {
  state.playlist = 0;
  state.pages = 0;
  state.stored = [];
});

it("71088-1: a JSON null body counts as no client snapshot and re-pages", async () => {
  const res = await POST(new Request("http://127.0.0.1:3000/api/playlists/p1/tracks", { method: "POST", headers: pageUserHeader("aaaaaaaaaaaa"), body: "null" }), {
    params: Promise.resolve({ id: "p1" }),
  });
  expect({ status: res.status, body: await res.json(), playlist: state.playlist, pages: state.pages, stored: state.stored }).toEqual({
    status: 200,
    body: { ok: true, changed: true, count: 0, snapshot: "s1" },
    playlist: 1,
    pages: 1,
    stored: [["p1", [], "s1"]],
  });
});

// Lane 71216, finding 71153-1: a body that does not parse (empty, or not JSON) also counts as no client
// snapshot and re-pages. route.ts:20's `.catch(() => ({}))` is what makes it so; without it req.json()
// rejects and the route answers 500 (mutant 1a of lane 71153, which no test caught).
it.each([
  ["an empty body", ""],
  ["a non-JSON body", "not json"],
])("71153-1: %s counts as no client snapshot and re-pages", async (_label, body) => {
  const res = await POST(new Request("http://127.0.0.1:3000/api/playlists/p1/tracks", { method: "POST", headers: pageUserHeader("aaaaaaaaaaaa"), body }), {
    params: Promise.resolve({ id: "p1" }),
  });
  expect({ status: res.status, body: await res.json(), playlist: state.playlist, pages: state.pages, stored: state.stored }).toEqual({
    status: 200,
    body: { ok: true, changed: true, count: 0, snapshot: "s1" },
    playlist: 1,
    pages: 1,
    stored: [["p1", [], "s1"]],
  });
});
