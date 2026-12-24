// Lane 71424, finding 71336-1: no test read the progress syncLibrary reports. Pins
// src/lib/sync/library.ts:48 `onProgress?.(0, total);` and :74 `onProgress?.(processed, total);`,
// whose numbers /api/tasks serves as-is to src/components/playlists-sync.tsx:57
// `if (!filled && task.total > 0) {`. Red on lane 71336's mutant 13 (:74 swapped to
// `onProgress?.(total, processed);`) and mutant 19 (:48 swapped to `onProgress?.(total, 0);`).
// Scripted Spotify and a scripted store, as tests/lane70161-sync-library-pins.test.ts does. No store, no Spotify.
import { describe, expect, it } from "vitest";
import { syncLibrary } from "@/lib/sync/library";

type FakeSp = Parameters<typeof syncLibrary>[0];
type FakeStore = Parameters<typeof syncLibrary>[1];

describe("71336-1 library.ts: the progress reports", () => {
  it("two owned playlists of 3 and 4 tracks, one owned by someone else, 2 liked songs: reports (0, 9), (3, 9), (7, 9), (9, 9)", async () => {
    const playlists = [
      { id: "mine3", ownerId: "me", trackCount: 3 },
      { id: "theirs5", ownerId: "someone", trackCount: 5 },
      { id: "mine4", ownerId: "me", trackCount: 4 },
    ];
    const head = { total: 2, topAddedAt: "2026-12-01T00:00:00Z" };
    const sp = {
      me: async () => ({ id: "me" }),
      myPlaylistsAll: async () =>
        playlists.map((p) => ({ id: p.id, name: p.id, ownerId: p.ownerId, image: null, trackCount: p.trackCount, snapshot: `${p.id}-s2` })),
      savedTracksHead: async () => head,
      playlistTracks: async () => [],
      savedTracks: async () => [],
      savedTracksPage: async () => ({ tracks: [], total: 0, topAddedAt: null, next: null }),
    } as unknown as FakeSp;
    const store = {
      storePlaylists: async () => {},
      getMeId: async () => null,
      getPlaylistSnapshots: async () => new Map(playlists.map((p) => [p.id, null])),
      readSavedRows: async () => [],
      // Lane 71812 (71740 A5), merged by lane 71758: the Liked read that spans rescans.
    getLikedFill: async () => null,
    storeLikedFillPage: async (ups: unknown[]) => ups.length,
    storeSavedDiff: async () => 0,
      getPlaylistSnapshot: async () => null,
      storePlaylistTracks: async () => false,
      getLikedSignals: async () => ({ total: 0, topAddedAt: null }),
      getSavedSyncedAt: async () => null,
      storeSavedTracks: async () => false,
      refreshAfterDurationArrivals: async () => {},
      recomputeUniqueSongCount: async () => {},
      maybeRecomputeAllTimeStats: async () => {},
      setLibrarySyncedAt: async () => {},
      setLibraryListedAt: async () => {},
    } as unknown as FakeStore;
    const progress: [number, number][] = [];
    await syncLibrary(sp, store, (processed, total) => progress.push([processed, total]));
    expect(progress).toEqual([
      [0, 9],
      [3, 9],
      [7, 9],
      [9, 9],
    ]);
  });
});
