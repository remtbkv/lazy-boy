// Lane 71790, finding 71785-6: one song can carry different track ids in different places (GOTCHAS:
// Spotify relinks), and findTrackWithPlaylists answered the lowest id among the song's variants
// plus every playlist holding ANY variant. The search and day-row menu then started each listed
// playlist at that one uri, which the playlist may not hold. Each playlist now comes with the uri of
// the variant it holds, and "Play from <playlist>" sends that one. Known answers (throwaway store):
// - the song as l71790v1 in playlist Yankee and as l71790v3 in playlist Zulu: the track is v1,
//   Yankee's uri is v1's, Zulu's is v3's;
// - a playlist holding two variants answers the one at its earlier position.
import { describe, expect, it } from "vitest";
import type { Track } from "@/lib/spotify";
import { ownerStore } from "./owner-store";

const variant = (id: string): Track => ({
  id,
  uri: `spotify:track:${id}`,
  title: "L71790 Relinked Song",
  artist: "L71790 Artist",
  album: "Album",
  albumImage: null,
  durationMs: 1000,
});
const other = (id: string): Track => ({ ...variant(id), title: `other ${id}` });

describe("71785-6: Play from <playlist> uses the variant that playlist holds", () => {
  const store = ownerStore();

  it("each playlist answers its own variant's uri", async () => {
    const me = (await store.getMeId()) ?? "me";
    for (const [id, name] of [
      ["l71790py", "Yankee"],
      ["l71790pz", "Zulu"],
      ["l71790pw", "Whiskey"],
    ]) {
      await store.upsertStoredPlaylist({ id, name, ownerId: me, image: null, trackCount: 2 });
    }
    await store.storePlaylistTracks("l71790py", [other("l71790o1"), variant("l71790v1")], "s0");
    await store.storePlaylistTracks("l71790pz", [variant("l71790v3"), other("l71790o2")], "s0");
    // Whiskey holds two variants: v4 at position 0, v2 at position 1.
    await store.storePlaylistTracks("l71790pw", [variant("l71790v4"), variant("l71790v2")], "s0");

    const { track, playlists } = await store.findTrackWithPlaylists("L71790 Relinked Song", "L71790 Artist");
    expect(track?.uri).toBe("spotify:track:l71790v1");
    const byId = Object.fromEntries(playlists.map((p) => [p.id, p]));
    expect(byId.l71790py).toEqual({ id: "l71790py", name: "Yankee", uri: "spotify:track:l71790v1" });
    expect(byId.l71790pz).toEqual({ id: "l71790pz", name: "Zulu", uri: "spotify:track:l71790v3" });
    expect(byId.l71790pw).toEqual({ id: "l71790pw", name: "Whiskey", uri: "spotify:track:l71790v4" });
    expect(playlists.length).toBe(3);
  });
});
