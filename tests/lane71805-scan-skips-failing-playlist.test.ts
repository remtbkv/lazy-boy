// Lane 71805, audit 71804 F2 (its probe, kept): src/lib/sync/library.ts read each changed owned playlist
// with no per-playlist catch, so a playlist whose read fails every time (a 5xx Spotify gives for that
// playlist, a malformed page, a 404 for a listed playlist) ended the scan there on every run: the
// playlists after it, Liked Songs and the library_synced_at stamp never landed. Now it is skipped
// with its stored rows and snapshot kept, so the next scan tries it again. A 429 still stops the scan.
// Harness: lane70161-sync-library-pins.test.ts's scripted Spotify and store.
import { describe, expect, it, vi } from "vitest";
import { SpotifyError } from "@/lib/spotify";
import { syncLibrary } from "@/lib/sync/library";

type FakeSp = Parameters<typeof syncLibrary>[0];
type FakeStore = Parameters<typeof syncLibrary>[1];

function harness(badError: () => Error = () => new SpotifyError(500, '{"error":{"status":500,"message":"Server error."}}')) {
  const listed = [
    { id: "p1", snapshot: "s1" },
    { id: "bad", snapshot: "s1" },
    { id: "p3", snapshot: "s1" },
  ];
  const cached = new Map<string, string | null>();
  const calls = { fetched: [] as string[], likedPages: 0, stamped: 0 };
  const head = { total: 2, topAddedAt: "2026-12-01T00:00:00Z" };
  const sp = {
    me: async () => ({ id: "me" }),
    myPlaylistsAll: async () =>
      listed.map((p) => ({ id: p.id, name: p.id, ownerId: "me", image: null, trackCount: 1, snapshot: p.snapshot })),
    savedTracksHead: async () => head,
    playlistTracks: async (id: string) => {
      calls.fetched.push(id);
      if (id === "bad") throw badError();
      return [];
    },
    savedTracks: async () => [],
    savedTracksPage: async () => {
      calls.likedPages++;
      return { tracks: [], total: head.total, topAddedAt: head.topAddedAt, next: null };
    },
  } as unknown as FakeSp;
  const store = {
    storePlaylists: async () => {},
    getMeId: async () => "me",
    getPlaylistSnapshots: async () => new Map(cached),
    readSavedRows: async () => [],
    storeSavedDiff: async (ups: unknown[]) => ups.length,
    storePlaylistTracks: async (id: string, _t: unknown, snapshot?: string | null) => {
      cached.set(id, snapshot ?? null);
      return false;
    },
    getLikedSignals: async () => ({ total: 0, topAddedAt: null }),
    getSavedSyncedAt: async () => null,
    storeSavedTracks: async () => 1,
    // The Liked read that spans rescans (lane 71812, 71740 A5), as merged by lane 71758.
    getLikedFill: async () => null,
    storeLikedFillPage: async (ups: unknown[]) => ups.length,
    refreshAfterDurationArrivals: async () => {},
    recomputeUniqueSongCount: async () => {},
    maybeRecomputeAllTimeStats: async () => {},
    setLibrarySyncedAt: async () => {
      calls.stamped++;
    },
    setLibraryListedAt: async () => {},
  } as unknown as FakeStore;
  return { sp, store, calls };
}

describe("lane 71805 (71804 F2): one playlist that always fails", () => {
  it("three scans in a row: the playlist after it, Liked Songs and the completion stamp still land", async () => {
    const h = harness();
    const errors: unknown[] = [];
    for (let i = 0; i < 3; i++) await syncLibrary(h.sp, h.store).catch((e) => errors.push(e));
    // Setup holds today: the scan reached the failing playlist on each run.
    expect(h.calls.fetched.filter((id) => id === "bad").length).toBe(3);
    // Wanted: the failing playlist is skipped (its old rows and snapshot kept) and the scan goes on.
    expect(h.calls.fetched).toContain("p3");
    expect(h.calls.likedPages).toBeGreaterThan(0);
    expect(h.calls.stamped).toBeGreaterThan(0);
  });
});

describe("lane 71805 (71804 F2): what still stops the scan, and what the skip keeps", () => {
  it("the failing playlist's snapshot is not stored, so the next scan reads it again", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const h = harness();
    await syncLibrary(h.sp, h.store);
    await syncLibrary(h.sp, h.store);
    // p1 and p3 landed with their snapshots on the first scan; only the bad one is read again.
    expect(h.calls.fetched).toEqual(["p1", "bad", "p3", "bad"]);
    expect(h.calls.stamped).toBe(2);
    vi.restoreAllMocks();
  });

  it("a 404 is skipped the same way, and the log names the position, not the playlist", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const h = harness(() => new SpotifyError(404, '{"error":{"status":404,"message":"Not found."}}'));
    await syncLibrary(h.sp, h.store);
    expect(h.calls.fetched).toContain("p3");
    expect(warn.mock.calls.map((c) => String(c[0]))).toEqual(["[library] owned playlist 2 of 3 skipped: Spotify answered 404"]);
    vi.restoreAllMocks();
  });

  it("a 429 on that playlist still ends the scan before the rest, Liked and the stamp", async () => {
    const h = harness(() => new SpotifyError(429, '{"error":{"status":429,"message":"rate"}}'));
    await expect(syncLibrary(h.sp, h.store)).rejects.toThrow();
    expect(h.calls.fetched).toEqual(["p1", "bad"]);
    expect(h.calls.likedPages).toBe(0);
    expect(h.calls.stamped).toBe(0);
  });

  it("an error that is not Spotify's answer (a network failure) still ends the scan", async () => {
    const h = harness(() => new TypeError("fetch failed"));
    await expect(syncLibrary(h.sp, h.store)).rejects.toThrow("fetch failed");
    expect(h.calls.stamped).toBe(0);
  });
});
