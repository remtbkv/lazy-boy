// Lane 72720, Rem's call 25 C (finding 70116-3): "K unique songs" on Playlists counts the user's own playlists plus
// Liked Songs, the set Home's search calls the library. It counted every cached playlist_tracks row, and opening a
// followed playlist caches its tracks (playlists/[id]/page.tsx, actions.ts), so K grew with each one opened.
// Real store (tests/setup.ts's throwaway SQLite file), real db.ts.
import { beforeEach, describe, expect, it } from "vitest";
import { ownerStore } from "./owner-store";
import { rawClient, resetStore, track } from "./adversarial/helpers";

const store = ownerStore();

async function library() {
  const c = await rawClient();
  await c.execute("INSERT OR REPLACE INTO meta (key, value) VALUES ('me_id', 'me')");
  await c.execute("INSERT OR REPLACE INTO playlists (id, name, owner_id) VALUES ('own1', 'Mine', 'me'), ('fol1', 'Theirs', 'them')");
  // The user's own playlist: two songs, one of them twice by letter case.
  await store.storePlaylistTracks("own1", [
    track("a1", { title: "Song One", artist: "Artist X" }),
    track("a2", { title: "SONG ONE", artist: "ARTIST X" }),
    track("b1", { title: "Song Two", artist: "Artist X" }),
  ]);
  // Liked Songs: one song of the own playlist and one song nowhere else.
  await c.execute("INSERT INTO tracks (id, name, artist, uri) VALUES ('s1', 'Liked Only', 'Artist Y', 'spotify:track:s1')");
  await c.execute("INSERT INTO saved_tracks (track_id, added_at, position) VALUES ('b1', NULL, 0), ('s1', NULL, 1)");
}

describe("72720 Q25: unique songs = own playlists + Liked Songs", () => {
  beforeEach(resetStore, 60_000);

  it("counts the own playlist's songs and Liked Songs, each song once", async () => {
    await library();
    expect(await store.recomputeUniqueSongCount()).toBe(3);
  });

  it("opening a followed playlist (its tracks cached) does not move the count", async () => {
    await library();
    expect(await store.recomputeUniqueSongCount()).toBe(3);
    await store.storePlaylistTracks("fol1", [
      track("f1", { title: "Followed A", artist: "Artist Z" }),
      track("f2", { title: "Followed B", artist: "Artist Z" }),
      track("f3", { title: "Song One", artist: "Artist X" }),
    ]);
    expect(await store.recomputeUniqueSongCount()).toBe(3);
    // `members` still sizes the whole membership walk (getLibraryTracks' charge reads it): 3 + 3.
    const c = await rawClient();
    const v = JSON.parse(String((await c.execute("SELECT value FROM meta WHERE key = 'unique_song_count'")).rows[0].value));
    expect(v).toMatchObject({ n: 3, members: 6 });
  });

  it("before the user's Spotify id is known, every cached playlist counts, with Liked Songs", async () => {
    await library();
    await store.storePlaylistTracks("fol1", [track("f1", { title: "Followed A", artist: "Artist Z" })]);
    const c = await rawClient();
    await c.execute("DELETE FROM meta WHERE key = 'me_id'");
    expect(await store.recomputeUniqueSongCount()).toBe(4);
  });
});
