// Lane 71752, finding 71740 A7: Clean before the library's first full scan finished ran
// syncLibrary(sp, store) inside the action with no pacing (clean/run.ts cleanPhase1): a second
// full scan beside the paced first one, every playlist and the whole Liked list, which the friend
// waited on. Now it refuses with LIBRARY_NOT_READY and makes no Spotify call; once the first scan
// has stamped library_synced_at, Clean runs as before.
import { beforeEach, describe, expect, it } from "vitest";
import { cleanPhase1, LIBRARY_NOT_READY } from "@/lib/clean/run";
import type { Track } from "@/lib/spotify/types";
import { ownerStore } from "./owner-store";
import { resetStore } from "./adversarial/helpers";

type Spotify = Parameters<typeof cleanPhase1>[0];

const track = (id: string): Track => ({
  id,
  title: `song ${id}`,
  artist: "artist",
  uri: `spotify:track:${id}`,
  album: undefined,
  albumImage: null,
  durationMs: 200_000,
});

/** Every method the clean or a library scan could call, each recorded. */
function fakeSpotify() {
  const calls: string[] = [];
  const rec =
    (name: string, value: unknown) =>
    async (...a: unknown[]) => {
      calls.push(`${name}${a.length && typeof a[0] === "string" ? `:${a[0]}` : ""}`);
      return value;
    };
  const sp = {
    me: rec("me", { id: "rem-spotify" }),
    myPlaylistsAll: rec("playlists", [{ id: "pl-1", name: "mine", ownerId: "rem-spotify", image: null, trackCount: 2, snapshot: "s1" }]),
    playlist: rec("playlist", { id: "pl-1", name: "mine", snapshot: "s1" }),
    playlistTracks: rec("tracks", [track("a"), track("b")]),
    // Clean reads an uncached target through it since 71769 (71740 For Rem 6).
    playlistTracksCounted: rec("tracks", { tracks: [track("a"), track("b")], leftOut: 0 }),
    savedTracksHead: rec("liked-head", { total: 0, topAddedAt: null }),
    savedTracksPage: rec("liked-page", { tracks: [], total: 0, next: null }),
    savedTracks: rec("liked-all", []),
    createPlaylist: rec("create", "new-pl"),
    addItems: rec("add", undefined),
  };
  return { sp: sp as unknown as Spotify, calls };
}

beforeEach(async () => {
  await resetStore();
});

describe("Clean before the first library scan has finished (71740 A7)", () => {
  it("refuses with the not-ready answer and makes no Spotify call", async () => {
    expect(await ownerStore().getLibrarySyncedAt()).toBeNull();
    const { sp, calls } = fakeSpotify();
    await expect(cleanPhase1(sp, ownerStore(), "pl-1", false)).rejects.toThrow(LIBRARY_NOT_READY);
    expect(calls).toEqual([]);
    expect(await ownerStore().getLibrarySyncedAt()).toBeNull();
  });

  it("runs from the stored index once the first scan has stamped library_synced_at, with no scan of its own", async () => {
    await ownerStore().setLibrarySyncedAt();
    const { sp, calls } = fakeSpotify();
    const { result } = await cleanPhase1(sp, ownerStore(), "pl-1", false);
    expect(result).toMatchObject({ name: "Cleaned: mine", unique: true });
    expect(calls).toEqual(["playlist:pl-1", "tracks:pl-1"]);
  });
});
