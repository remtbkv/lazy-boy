// Lane 70162 (hand mutants over src/app/api/): /api/playlists/[id]/tracks, one playlist's
// freshness check. CLAUDE.md: it "re-pages its tracks into the DB unless the client's snapshot_id
// and Spotify's match (no snapshot from either side re-pages)"; route.ts:40-42 answers a Spotify
// 429 as 429 "so the client (and the logs) don't read a routine cooldown as a 500". Red on
// mutants M64 (the match without its two presence guards: no snapshot on either side reads as
// unchanged) and M65 (the 429 answered 500). Spotify and the store are stubbed.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { pageUserHeader } from "@/lib/user-storage";

const state = vi.hoisted(() => ({
  spotifySnapshot: undefined as string | undefined,
  pages: 0,
  stored: 0,
  fail: null as null | number,
  SpotifyError: class SpotifyError extends Error {
    constructor(
      public status: number,
      message: string,
    ) {
      super(message);
    }
  },
}));

vi.mock("@/lib/auth", () => ({
  auth: async () => ({ user: {}, uid: "aaaaaaaaaaaa", admin: true }),
  spotifyAccessTokenFor: async () => "tok",
}));
vi.mock("@/lib/spotify", () => ({
  SpotifyError: state.SpotifyError,
  spotifyClient: () => ({
    playlist: async (id: string) => {
      if (state.fail) throw new state.SpotifyError(state.fail, `Spotify ${state.fail}`);
      return { id, name: "P", snapshot: state.spotifySnapshot };
    },
    playlistTracks: async () => {
      state.pages++;
      return [{ id: "t1" }, { id: "t2" }];
    },
  }),
}));
vi.mock("@/lib/db", () => ({
  forUser: () => ({
    storePlaylistTracks: async () => {
      state.stored++;
    },
  }),
}));

const { POST } = await import("@/app/api/playlists/[id]/tracks/route");
const call = (body: unknown) =>
  POST(new Request("http://127.0.0.1:3000/api/playlists/p1/tracks", { method: "POST", headers: pageUserHeader("aaaaaaaaaaaa"), body: JSON.stringify(body) }), {
    params: Promise.resolve({ id: "p1" }),
  });

describe("/api/playlists/[id]/tracks (lane 70162)", () => {
  beforeEach(() => {
    state.spotifySnapshot = undefined;
    state.pages = 0;
    state.stored = 0;
    state.fail = null;
  });

  it("M64: no snapshot from either side re-pages", async () => {
    const res = await call({});
    expect({ body: await res.json(), pages: state.pages, stored: state.stored }).toEqual({
      body: { ok: true, changed: true, count: 2, snapshot: null },
      pages: 1,
      stored: 1,
    });
  });

  it("control: equal snapshots on both sides cost no re-page", async () => {
    state.spotifySnapshot = "s1";
    expect(await (await call({ snapshot: "s1" })).json()).toEqual({ ok: true, changed: false });
    expect(state.pages).toBe(0);
  });

  it("M65: a Spotify 429 answers 429, another failure 500", async () => {
    state.fail = 429;
    expect((await call({ snapshot: "s1" })).status).toBe(429);
    state.fail = 502;
    expect((await call({ snapshot: "s1" })).status).toBe(500);
  });
});
