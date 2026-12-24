// Lane b1218_lazyboy_71336_1, finding 71336-1: no test read the progress syncLibrary reports, though
// /api/tasks serves the numbers as-is and components/playlists-sync.tsx reads task.total. Seeded
// mutants 13 (library.ts `onProgress?.(processed, total)` swapped to `(total, processed)`) and 19
// (the opening `onProgress?.(0, total)`) passed every test. syncLibrary against a scripted Spotify
// and a scripted store (as lane70161-sync-library-pins.test.ts does): two owned playlists of 3 and
// 4 songs, one playlist someone else owns (its 50 songs count toward nothing) and 2 liked songs
// report songs looked through / total after the probe, after each owned playlist and after Liked.
// No store, no Spotify.
import { expect, it } from "vitest";
import { syncLibrary } from "@/lib/sync/library";

type FakeSp = Parameters<typeof syncLibrary>[0];
type FakeStore = Parameters<typeof syncLibrary>[1];

it("two owned playlists of 3 and 4 songs, one followed playlist and 2 liked songs report (0, 9), (3, 9), (7, 9), (9, 9)", async () => {
  const head = { total: 2, topAddedAt: "2026-12-01T00:00:00Z" };
  const playlists = [
    { id: "a", name: "a", ownerId: "me", image: null, trackCount: 3, snapshot: "a2" },
    { id: "theirs", name: "theirs", ownerId: "friend", image: null, trackCount: 50, snapshot: "t1" },
    { id: "b", name: "b", ownerId: "me", image: null, trackCount: 4, snapshot: "b2" },
  ];
  const sp = {
    me: async () => ({ id: "me" }),
    myPlaylistsAll: async () => playlists,
    savedTracksHead: async () => head,
    playlistTracks: async () => [],
    savedTracks: async () => [],
    savedTracksPage: async () => ({ tracks: [], total: 0, topAddedAt: null, next: null }),
  } as unknown as FakeSp;
  const store = {
    storePlaylists: async () => {},
    getMeId: async () => null,
    getPlaylistSnapshots: async () => new Map(playlists.map((p) => [p.id, "old"])),
    readSavedRows: async () => [],
    // Lane 71812 (71740 A5), merged by lane 71758: the Liked read that spans rescans.
    getLikedFill: async () => null,
    storeLikedFillPage: async (ups: unknown[]) => ups.length,
    storeSavedDiff: async () => 0,
    getPlaylistSnapshot: async () => "old",
    storePlaylistTracks: async () => false,
    getLikedSignals: async () => head,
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
