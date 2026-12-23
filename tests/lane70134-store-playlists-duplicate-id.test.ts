// Lane 70134 (finding 70116-1, from lane 70116's audit): /me/playlists is paged by offset, so a
// playlist created or followed while a scan pages it shifts the list down one and the next page
// repeats an entry. storePlaylists' rewrite tier inserted every incoming row with a plain INSERT into
// `playlists (id TEXT PRIMARY KEY)`, so the repeat aborted the whole batch and syncLibrary threw at its
// first step: no list, no playlist's tracks, no Liked Songs, no library_synced_at. storePlaylists now
// drops repeated ids before the diff, keeping the first.
//
// Control: two playlists with different ids and the same fields (name, owner, art, count) are both
// kept, in Spotify's order, so the drop keys on the id and nothing else.
//
// Real store (throwaway file), real syncLibrary, a fake Spotify whose /me/playlists answer repeats p2.
import { beforeEach, describe, expect, it } from "vitest";
import { syncLibrary } from "@/lib/sync/library";
import { ownerStore } from "./owner-store";
import { resetStore, track } from "./adversarial/helpers";

const store = ownerStore();
const pl = (id: string, name = `List ${id}`) => ({ id, name, ownerId: "me", image: null, trackCount: 1, snapshot: `s-${id}` });

function spotify(list: ReturnType<typeof pl>[]) {
  return {
    me: async () => ({ id: "me" }),
    myPlaylistsAll: async () => list,
    savedTracksHead: async () => ({ total: 1, topAddedAt: "2026-01-01T00:00:00.000Z" }),
    playlistTracks: async (id: string) => [track(`in-${id}`)],
    savedTracks: async () => [track("liked")],
    savedTracksPage: async () => {
      const tracks = [track("liked")];
      return { tracks, total: tracks.length, topAddedAt: null, next: null };
    },
  };
}

describe("70116-1: a repeated playlist in the /me/playlists answer", () => {
  beforeEach(resetStore);

  it("storePlaylists keeps one row per id, the first, instead of throwing", async () => {
    await store.storePlaylists([pl("p1"), pl("p2"), pl("p3")], "me");
    let err = "";
    // A playlist created on top mid-scan: page 2 starts with page 1's last row again.
    await store
      .storePlaylists([pl("new"), pl("p1"), pl("p2"), pl("p2", "Later copy"), pl("p3")], "me")
      .catch((e) => (err = String(e)));
    const got = (await store.getStoredPlaylists()).map((p) => [p.id, p.name]);
    console.log(`[70134] storePlaylists error="${err}" stored=${JSON.stringify(got)}`);
    expect(err).toBe("");
    expect(got).toEqual([
      ["new", "List new"],
      ["p1", "List p1"],
      ["p2", "List p2"],
      ["p3", "List p3"],
    ]);
  });

  it("a library sync over that answer still caches the playlists and Liked Songs", async () => {
    let err = "";
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await syncLibrary(spotify([pl("p1"), pl("p2"), pl("p2"), pl("p3")]) as any, store).catch((e) => (err = String(e)));
    const synced = await store.getLibrarySyncedAt();
    const lib = (await store.getLibraryTracks()).map((t) => t.id).sort();
    console.log(`[70134] syncLibrary error="${err}" library_synced_at=${synced} library=${JSON.stringify(lib)}`);
    expect(err).toBe("");
    expect(synced).not.toBeNull();
    expect(lib).toEqual(["in-p1", "in-p2", "in-p3", "liked"]);
  });

  it("control: distinct ids with identical fields are all kept, in Spotify's order", async () => {
    await store.storePlaylists([pl("a", "Same"), pl("b", "Same"), pl("c", "Same")], "me");
    const ids = (await store.getStoredPlaylists()).map((p) => p.id);
    console.log(`[70134] control stored=${JSON.stringify(ids)}`);
    expect(ids).toEqual(["a", "b", "c"]);
  });
});
