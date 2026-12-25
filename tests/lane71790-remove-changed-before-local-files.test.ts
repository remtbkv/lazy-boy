// Lane 71790, finding 71785-7: removing one copy of a repeated song compared Spotify's track count
// with the cache before it compared snapshots, so a playlist that gained a song on Spotify since it
// was cached answered "has local files or episodes ... Remove it in Spotify", re-read nothing, and
// answered the same on every press until a reload. Known answers (scripted Spotify, throwaway store):
// - cache [A,B,A] at s0, Spotify [A,B,A,C] at s9: "changed", the cache refreshed to [A,B,A,C],
//   nothing written to Spotify;
// - cache [A,B,A] at s0, Spotify the same songs plus one local file at s9: the local-files answer,
//   nothing written (the fresh list matches, so the count still says local files);
// - the same at s0 (snapshot unchanged): the local-files answer, as before.
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Track } from "@/lib/spotify";

vi.mock("next/server", () => ({ after: () => {} }));
vi.mock("next/navigation", () => ({ unstable_rethrow: () => {}, redirect: () => {} }));
vi.mock("@/lib/auth", () => ({}));
vi.mock("@/lib/require-user", async () => {
  const { ownerUid } = await import("./owner-store");
  return { requireActionUser: async () => ({ uid: ownerUid(), admin: true }) };
});
vi.mock("@/lib/session", async () => {
  const { spotifyClient } = await import("@/lib/spotify");
  const { ownerUid } = await import("./owner-store");
  return {
    getSpotify: async () => spotifyClient(ownerUid(), { uid: ownerUid(), accessToken: "test-token" }, false, "sim"),
  };
});

const uri = (id: string) => `spotify:track:${id}`;
const track = (id: string): Track => ({
  id,
  uri: uri(id),
  title: id,
  artist: "Artist",
  album: "Album",
  albumImage: null,
  durationMs: 1000,
});
const A = track("l71790la");
const B = track("l71790lb");
const C = track("l71790lc");

// tests/remove-duplicate-copy.test.ts's one-playlist Spotify: `localFiles` extra items count in the
// header's total but never come back as tracks. Writes are recorded; anything off Spotify throws.
function scriptSpotify(items: string[], snapshot: string, localFiles = 0) {
  const pl = { items: [...items], snapshot, writes: 0 };
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.hostname !== "api.spotify.com") throw new Error(`unscripted fetch ${url}`);
    const method = init?.method ?? "GET";
    const ok = (o: unknown) => new Response(JSON.stringify(o), { status: 200 });
    if (method === "GET" && url.pathname.endsWith("/items")) {
      return ok({
        items: pl.items.map((u) => {
          const id = u.split(":")[2];
          return {
            added_at: null,
            item: { id, uri: u, name: id, artists: [{ name: "Artist" }], album: { name: "Album", images: [] }, duration_ms: 1000 },
          };
        }),
        total: pl.items.length,
        next: null,
      });
    }
    if (method === "GET") {
      return ok({
        id: "p",
        name: "P",
        description: "",
        owner: { id: "me", display_name: "me" },
        tracks: { total: pl.items.length + localFiles },
        images: [],
        public: false,
        collaborative: false,
        snapshot_id: pl.snapshot,
      });
    }
    pl.writes++;
    return ok({ snapshot_id: "moved" });
  });
  return pl;
}

const db = (await import("./owner-store")).ownerStore();
const actions = await import("@/app/(app)/actions");
const cachedUris = async (id: string) => (await db.getPlaylistTrackOrder(id)).map((t) => t.uri);
const CHANGED = { ok: false, error: "This playlist changed on Spotify. The list is refreshed; try again." };
const LOCAL = {
  ok: false,
  error: "This playlist has local files or episodes, so the other copy can't be put back in place. Remove it in Spotify.",
};

describe("71785-7: a changed playlist is reported changed, not as holding local files", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("a song added on Spotify since the cache: changed, cache refreshed", async () => {
    await db.storePlaylistTracks("l71790q1", [A, B, A], "s0");
    const pl = scriptSpotify([A.uri, B.uri, A.uri, C.uri], "s9");
    expect(await actions.removeFromPlaylistAction(process.env.OWNER_UID as string, "l71790q1", A.uri, 2)).toEqual(CHANGED);
    expect(pl.writes).toBe(0);
    expect(await cachedUris("l71790q1")).toEqual([A.uri, B.uri, A.uri, C.uri]);
  });

  it("a local file and a moved snapshot over the same songs: local files", async () => {
    await db.storePlaylistTracks("l71790q2", [A, B, A], "s0");
    const pl = scriptSpotify([A.uri, B.uri, A.uri], "s9", 1);
    expect(await actions.removeFromPlaylistAction(process.env.OWNER_UID as string, "l71790q2", A.uri, 2)).toEqual(LOCAL);
    expect(pl.writes).toBe(0);
  });

  it("a local file at an unchanged snapshot: local files", async () => {
    await db.storePlaylistTracks("l71790q3", [A, B, A], "s0");
    const pl = scriptSpotify([A.uri, B.uri, A.uri], "s0", 1);
    expect(await actions.removeFromPlaylistAction(process.env.OWNER_UID as string, "l71790q3", A.uri, 2)).toEqual(LOCAL);
    expect(pl.writes).toBe(0);
  });
});
