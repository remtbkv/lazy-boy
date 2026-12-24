// Lane 70285, findings 70161-3 and 70161-4 (ported from lane 70161's lane70161-sync-library-pins.test.ts):
// hand mutants over src/lib/sync/library.ts that the existing suite let through.
// syncLibrary against a scripted Spotify and a scripted store that records which reads and writes
// the sync made. Each case pins one gate: the snapshot compare for a playlist with no snapshot, the
// Liked probe's three triggers and its one-day safety net (70161-3), the pacing between fetches, the
// derived-count refresh on a change and on a steady sync, and the library_synced_at stamp (70161-4).
// Red on lane 70161's mutants L01, L04, L05, L07, L09, L10, L13, L14; the control stays green on all.
// No store, no Spotify.
import { describe, expect, it } from "vitest";
import { syncLibrary } from "@/lib/sync/library";

type FakeSp = Parameters<typeof syncLibrary>[0];
type FakeStore = Parameters<typeof syncLibrary>[1];

const HOUR = 60 * 60 * 1000;
type Pl = { id: string; snapshot: string | null; cached: string | null };

function harness(opts: {
  playlists?: Pl[];
  head?: { total: number; topAddedAt: string | null };
  signals?: { total: number; topAddedAt: string | null };
  savedAgoMs?: number | null;
}) {
  const playlists = opts.playlists ?? [];
  const head = opts.head ?? { total: 3, topAddedAt: "2026-12-01T00:00:00Z" };
  const calls = { fetched: [] as string[], fetchedAt: [] as number[], liked: 0, unique: 0, alltime: 0, stamped: 0 };
  const sp = {
    me: async () => ({ id: "me" }),
    myPlaylistsAll: async () =>
      playlists.map((p) => ({ id: p.id, name: p.id, ownerId: "me", image: null, trackCount: 1, snapshot: p.snapshot })),
    savedTracksHead: async () => head,
    playlistTracks: async (id: string) => {
      calls.fetched.push(id);
      calls.fetchedAt.push(Date.now());
      return [];
    },
    savedTracks: async () => [],
    // Lane 71710: production's syncLiked starts every Liked read with its newest page (liked-diff.ts)
    // and pages the whole list (savedTracks) only when the stored rows cannot match it, so a read
    // of Liked is counted here.
    savedTracksPage: async () => {
      calls.liked++;
      const tracks = Array.from({ length: head.total }, (_, i) => ({ id: `liked${i}`, addedAt: head.topAddedAt }));
      return { tracks, total: head.total, topAddedAt: head.topAddedAt, next: null };
    },
  } as unknown as FakeSp;
  const saved = opts.savedAgoMs === undefined ? HOUR : opts.savedAgoMs;
  const store = {
    storePlaylists: async () => {},
    getPlaylistSnapshot: async (id: string) => playlists.find((p) => p.id === id)?.cached ?? null,
    // Lane 71710: what production's syncLibrary also reads (the stored me_id, every snapshot in
    // one read, the stored Liked rows) and writes (the Liked diff).
    getMeId: async () => null,
    getPlaylistSnapshots: async () => new Map(playlists.map((p) => [p.id, p.cached ?? null])),
    readSavedRows: async () => [],
    // Lane 71812 (71740 A5), merged by lane 71758: the Liked read that spans rescans.
    getLikedFill: async () => null,
    storeLikedFillPage: async (ups: unknown[]) => ups.length,
    storeSavedDiff: async (ups: unknown[]) => ups.length,
    storePlaylistTracks: async () => false,
    getLikedSignals: async () => opts.signals ?? head,
    getSavedSyncedAt: async () => (saved === null ? null : new Date(Date.now() - saved).toISOString()),
    storeSavedTracks: async () => 1, // lane 71710: production returns the rows written
    refreshAfterDurationArrivals: async () => {},
    recomputeUniqueSongCount: async () => {
      calls.unique++;
    },
    maybeRecomputeAllTimeStats: async () => {
      calls.alltime++;
    },
    setLibrarySyncedAt: async () => {
      calls.stamped++;
    },
    setLibraryListedAt: async () => {},
  } as unknown as FakeStore;
  return { sp, store, calls };
}

describe("70161 library.ts: the snapshot gate", () => {
  // Reach PLAUSIBLE only: it needs Spotify to send a playlist without snapshot_id, which is unmeasured
  // (finding 70161-4). Landed as a pin on the `!p.snapshot ||` arm.
  it("pin, reach PLAUSIBLE: a playlist Spotify sends with no snapshot is re-fetched even when the cache holds none either", async () => {
    const h = harness({ playlists: [{ id: "nosnap", snapshot: null, cached: null }] });
    await syncLibrary(h.sp, h.store);
    expect(h.calls.fetched).toEqual(["nosnap"]);
  });

  it("control (green on every mutant): a matching snapshot is not re-fetched, a moved one is", async () => {
    const h = harness({
      playlists: [
        { id: "same", snapshot: "s1", cached: "s1" },
        { id: "moved", snapshot: "s2", cached: "s1" },
      ],
    });
    await syncLibrary(h.sp, h.store);
    expect(h.calls.fetched).toEqual(["moved"]);
  });
});

describe("70161 library.ts: the Liked probe and its one-day safety net", () => {
  it("probe matches, last full fetch 23 h ago: Liked is not paged", async () => {
    const h = harness({ savedAgoMs: 23 * HOUR });
    await syncLibrary(h.sp, h.store);
    expect(h.calls.liked).toBe(0);
  });

  it("probe matches, last full fetch 25 h ago: Liked is paged (the daily safety net)", async () => {
    const h = harness({ savedAgoMs: 25 * HOUR });
    await syncLibrary(h.sp, h.store);
    expect(h.calls.liked).toBe(1);
  });

  it("probe matches, never fully fetched: Liked is paged", async () => {
    const h = harness({ savedAgoMs: null });
    await syncLibrary(h.sp, h.store);
    expect(h.calls.liked).toBe(1);
  });

  it("same count, newer top added_at (one liked, one unliked an hour after the last fetch): Liked is paged", async () => {
    const h = harness({ head: { total: 3, topAddedAt: "2026-12-09T00:00:00Z" }, signals: { total: 3, topAddedAt: "2026-12-01T00:00:00Z" } });
    await syncLibrary(h.sp, h.store);
    expect(h.calls.liked).toBe(1);
  });

  it("one song unliked (count down, same top): Liked is paged", async () => {
    const h = harness({ head: { total: 2, topAddedAt: "2026-12-01T00:00:00Z" }, signals: { total: 3, topAddedAt: "2026-12-01T00:00:00Z" } });
    await syncLibrary(h.sp, h.store);
    expect(h.calls.liked).toBe(1);
  });

  it("a Liked change counts as a library change: the derived counts are refreshed", async () => {
    const h = harness({ head: { total: 2, topAddedAt: "2026-12-01T00:00:00Z" }, signals: { total: 3, topAddedAt: "2026-12-01T00:00:00Z" } });
    await syncLibrary(h.sp, h.store);
    expect({ unique: h.calls.unique, alltime: h.calls.alltime }).toEqual({ unique: 1, alltime: 1 });
  });
});

describe("70161 library.ts: pacing, derived counts, the stamp", () => {
  it("paceMs 60 over three changed playlists: each fetch waits the pace after the one before", async () => {
    const h = harness({
      playlists: ["a", "b", "c"].map((id) => ({ id, snapshot: `${id}2`, cached: `${id}1` })),
    });
    await syncLibrary(h.sp, h.store, undefined, { paceMs: 60 });
    const gaps = h.calls.fetchedAt.slice(1).map((t, i) => t - h.calls.fetchedAt[i]);
    expect(gaps.length).toBe(2);
    for (const g of gaps) expect(g).toBeGreaterThanOrEqual(55);
  });

  it("a steady sync (nothing moved) refreshes no derived count and still stamps library_synced_at", async () => {
    const h = harness({ playlists: [{ id: "same", snapshot: "s1", cached: "s1" }] });
    await syncLibrary(h.sp, h.store);
    expect({ unique: h.calls.unique, alltime: h.calls.alltime, stamped: h.calls.stamped }).toEqual({ unique: 0, alltime: 0, stamped: 1 });
  });
});
