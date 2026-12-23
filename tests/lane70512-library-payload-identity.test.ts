// Lane 70512 (hand mutants over db.ts's search-payload sections). readLibraryIndex collapses a
// song onto one row by IDENTITY, lower(artist) + lower(name) ("IDENTITY, not track id" in db.ts:
// Spotify re-issues the same song under another id, and the client merges the library and history
// payloads on that same key), and lists a playlist once per song ("both collapse here, so a
// playlist is listed once per song"). No test held either: the search payload tests seed one id
// per song. Known answers over the throwaway local SQLite file (tests/setup.ts).
import { beforeAll, describe, expect, it } from "vitest";
import type { LibraryIndex } from "@/lib/db";
import { ownerStore } from "./owner-store";
import { resetStore, track } from "./adversarial/helpers";

const store = ownerStore();
let idx: LibraryIndex;

beforeAll(async () => {
  await resetStore();
  await store.storePlaylists([{ id: "pl-road", name: "Road", ownerId: "me", image: null, trackCount: 3 }], "me");
  // The same song under two ids (a re-issue), with the artist and the title cased differently,
  // both in Road; and one other song.
  await store.storePlaylistTracks(
    "pl-road",
    [
      track("orig", { artist: "The Band", title: "Night Drive" }),
      track("reissue", { artist: "the band", title: "night drive" }),
      track("other", { artist: "Someone", title: "Else" }),
      // No album name and no art, as an empty string: the interner's "none" is -1 for "" too.
      track("bare", { artist: "Bare", title: "No Art", album: "", albumImage: "" }),
    ],
    "snap-1",
  );
  // A song only in Liked Songs: in the library payload with no playlists (LibraryTrack's doc).
  await store.storeSavedTracks([track("liked", { artist: "Liked Artist", title: "Only Liked", albumImage: "https://img/liked" })]);
  idx = await store.getLibraryIndex(null);
}, 120_000);

describe("lane 70512: the library payload's song identity", () => {
  it("one row per song whatever the casing of its artist and title", () => {
    const rows = idx.tracks.filter(([, artist]) => artist.toLowerCase() === "the band");
    expect(rows).toHaveLength(1);
    expect(idx.tracks).toHaveLength(4);
  });

  it("an empty album name and empty art are -1 (none), not an interned \"\"", () => {
    const row = idx.tracks.find(([name]) => name === "No Art");
    expect(row?.[2]).toBe(-1);
    expect(row?.[3]).toBe(-1);
    expect(idx.images).not.toContain("");
    expect(idx.albums).not.toContain("");
  });

  it("a song only in Liked Songs is in the library, with its album and art and no playlists", () => {
    const row = idx.tracks.find(([name]) => name === "Only Liked");
    expect(row).toBeDefined();
    const [, artist, image, album, playlists] = row!;
    expect(artist).toBe("Liked Artist");
    expect(idx.images[image]).toBe("https://img/liked");
    expect(idx.albums[album]).toBe("Album liked");
    expect(playlists).toEqual([]);
  });

  it("the re-issued song lists its playlist once", () => {
    const row = idx.tracks.find(([, artist]) => artist.toLowerCase() === "the band");
    expect(row?.[4].map((i) => idx.playlists[i])).toEqual(["Road"]);
  });
});
