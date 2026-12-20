// Lane 70414 (hand mutants over db.ts's preferences/context lookups): the two reads behind a play's
// context and a search row's playlists, against their own doc comments.
//
// playedTracksInContext (Resume): "Every play from a given playback context ... oldest→newest", with
// name/artist "so callers can fall back to a name+artist match" (LEFT JOIN: a play keeps its row when
// the track row is missing).
// findTrackWithPlaylists (the search row's context menu): the track "by song identity — lower(artist),
// lower(name)" plus "every named playlist any id-variant of the song sits in", in library order.
//
// Real store (tests/setup.ts's throwaway file), no Spotify. Rows are written raw so each case states
// exactly what is stored.
import { beforeEach, describe, expect, it } from "vitest";
import { rawClient, resetStore } from "./adversarial/helpers";
import { ownerStore } from "./owner-store";

const CTX = "spotify:playlist:ctx1";

async function trackRow(id: string, name: string, artist: string): Promise<void> {
  const c = await rawClient();
  await c.execute({
    sql: "INSERT INTO tracks (id, name, artist, uri, album, album_image, duration_ms) VALUES (?, ?, ?, ?, NULL, NULL, 200000)",
    args: [id, name, artist, `spotify:track:${id}`],
  });
}
async function playRow(trackId: string, playedAt: string, contextUri: string | null): Promise<void> {
  const c = await rawClient();
  await c.execute({
    sql: "INSERT INTO plays (track_id, played_at, context_type, context_uri) VALUES (?, ?, ?, ?)",
    args: [trackId, playedAt, contextUri ? "playlist" : null, contextUri],
  });
}
async function playlistRow(id: string, name: string, position: number, trackIds: string[]): Promise<void> {
  const c = await rawClient();
  await c.execute({
    sql: "INSERT INTO playlists (id, name, owner_id, image, track_count, position) VALUES (?, ?, 'me', NULL, ?, ?)",
    args: [id, name, trackIds.length, position],
  });
  for (let i = 0; i < trackIds.length; i++) {
    await c.execute({
      sql: "INSERT INTO playlist_tracks (playlist_id, position, track_id, added_at) VALUES (?, ?, ?, NULL)",
      args: [id, i, trackIds[i]],
    });
  }
}

beforeEach(async () => {
  await resetStore();
});

describe("playedTracksInContext: the context's plays, oldest first", () => {
  it("returns only this context's plays, ascending by played_at, with name and artist", async () => {
    await trackRow("a", "Alpha", "Ann");
    await trackRow("b", "Beta", "Bob");
    await playRow("b", "2026-12-01T10:05:00.000Z", CTX);
    await playRow("a", "2026-12-01T10:00:00.000Z", CTX);
    await playRow("a", "2026-12-01T10:10:00.000Z", "spotify:playlist:other");
    await playRow("b", "2026-12-01T10:12:00.000Z", "spotify:playlist:CTX1"); // ids are case-sensitive base62
    // A play with no context (an album/search play) is not a play "from" this playlist.
    await playRow("b", "2026-12-01T10:15:00.000Z", null);
    expect(await ownerStore().playedTracksInContext(CTX)).toEqual([
      { trackId: "a", name: "Alpha", artist: "Ann", playedAt: "2026-12-01T10:00:00.000Z" },
      { trackId: "b", name: "Beta", artist: "Bob", playedAt: "2026-12-01T10:05:00.000Z" },
    ]);
  });

  it("keeps a play whose track row is missing, with null name and artist", async () => {
    await playRow("ghost", "2026-12-01T10:00:00.000Z", CTX);
    expect(await ownerStore().playedTracksInContext(CTX)).toEqual([
      { trackId: "ghost", name: null, artist: null, playedAt: "2026-12-01T10:00:00.000Z" },
    ]);
  });
});

describe("findTrackWithPlaylists: the song by identity and every playlist any id-variant sits in", () => {
  it("one id: the track and its playlist", async () => {
    await trackRow("t1", "Solo", "Sam");
    await playlistRow("p1", "Only", 0, ["t1"]);
    const found = await ownerStore().findTrackWithPlaylists("Solo", "Sam");
    expect(found.track?.id).toBe("t1");
    // Each playlist names the variant it holds, which a play from it starts (lane 71790).
    expect(found.playlists).toEqual([{ id: "p1", name: "Only", uri: "spotify:track:t1" }]);
  });

  it("matches artist and name case-insensitively (ASCII, as SQLite's lower folds)", async () => {
    await trackRow("t1", "Let It Be", "The Beatles");
    const found = await ownerStore().findTrackWithPlaylists("let it be", "THE BEATLES");
    expect(found.track?.id).toBe("t1");
  });

  it("id variants: the lowest id's row, every playlist of any variant once, in library position order", async () => {
    // Three ids for one song (relinking / duplicate releases).
    await trackRow("v2", "Same Song", "Same Artist");
    await trackRow("v1", "same song", "same artist");
    await trackRow("v3", "SAME SONG", "Same Artist");
    await trackRow("other", "Other", "Same Artist");
    // Positions run opposite to name order, so a name sort is visible.
    await playlistRow("pz", "Zulu", 0, ["v3"]);
    await playlistRow("py", "Yankee", 1, ["v1", "v2", "v1"]); // two variants, one twice: listed once
    await playlistRow("px", "Xray", 2, ["v2"]);
    await playlistRow("pw", "Whiskey", 3, ["other"]); // another song by the artist: not listed
    const found = await ownerStore().findTrackWithPlaylists("Same Song", "Same Artist");
    expect(found.track?.id).toBe("v1");
    expect(found.track?.title).toBe("same song");
    expect(found.playlists).toEqual([
      { id: "pz", name: "Zulu", uri: "spotify:track:v3" },
      { id: "py", name: "Yankee", uri: "spotify:track:v1" },
      { id: "px", name: "Xray", uri: "spotify:track:v2" },
    ]);
  });

  it("no such song: no track and no playlists", async () => {
    await trackRow("t1", "Solo", "Sam");
    expect(await ownerStore().findTrackWithPlaylists("Nope", "Sam")).toEqual({ track: null, playlists: [] });
  });
});
