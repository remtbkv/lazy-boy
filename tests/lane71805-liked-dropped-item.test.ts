// Lane 71805, audit 71804 F5: likedHead compared the stored ROW count plus the new head rows with
// Spotify's RAW total. The store holds only what normTrack keeps (resources.ts drops an item with no
// track, no id, or a local file), so for a Liked list holding one such item the two never agreed and
// every like was answered "refetch": the whole list paged again (N / 50 calls) where one page was
// enough. The full refetch also stored the kept count as liked_total, so the next scan's probe saw
// the count move and read Liked again. Now likedHead measures the growth from Spotify's count at the
// last write (meta liked_total), and the refetch stores Spotify's count.
import { describe, expect, it } from "vitest";
import { likedHead, type LikedFill, type LikedRow } from "@/lib/liked-diff";
import type { Track } from "@/lib/spotify";
import { syncLibrary } from "@/lib/sync/library";

const row = (i: number): LikedRow => ({ trackId: `t${i}`, addedAt: `2026-11-${String(10 + i).padStart(2, "0")}T00:00:00Z` });

describe("likedHead with an item the store never holds (the audit's probe)", () => {
  const stored = [row(3), row(2), row(1)]; // the three kept rows; Spotify's raw list also has one dropped item

  it("control: with no dropped item, one new like is a one-page diff", () => {
    const fresh = row(4);
    expect(likedHead([fresh, ...stored], 4, stored, false, 3)).toEqual({ kind: "diff", upserts: [fresh], deletes: [] });
    // With Spotify's count unknown, the stored rows stand in, as before.
    expect(likedHead([fresh, ...stored], 4, stored, false)).toEqual({ kind: "diff", upserts: [fresh], deletes: [] });
  });

  it("one dropped item in the list: one new like is still a one-page diff, not a full refetch", () => {
    const fresh = row(4);
    // Spotify's count was 4 at the last write (3 kept + 1 dropped); with the new like, 5.
    expect(likedHead([fresh, ...stored], 5, stored, false, 4)).toEqual({ kind: "diff", upserts: [fresh], deletes: [] });
  });

  it("an unlike the head cannot see still refetches", () => {
    const fresh = row(4);
    // One new like and one unlike: the count stays 4, which the growth of one cannot explain.
    expect(likedHead([fresh, ...stored], 4, stored, false, 4)).toEqual({ kind: "refetch" });
  });
});

// ── the scan: Spotify's count is what the store records ──────────────────────────────────────────

type FakeSp = Parameters<typeof syncLibrary>[0];
type FakeStore = Parameters<typeof syncLibrary>[1];

const track = (r: LikedRow): Track => ({
  id: r.trackId,
  uri: `spotify:track:${r.trackId}`,
  title: r.trackId,
  artist: "A",
  album: "B",
  albumImage: null,
  durationMs: 1000,
  addedAt: r.addedAt ?? undefined,
});

/** Spotify's Liked list: `kept` newest first, plus one item normTrack drops (counted in `total`). */
function harness(kept: LikedRow[]) {
  const spotify = { kept: [...kept] };
  const rawTotal = () => spotify.kept.length + 1;
  const calls = { full: 0, pages: 0 };
  const db = { rows: [] as LikedRow[], total: 0, top: null as string | null, synced: null as string | null, fill: null as LikedFill | null };
  const newestFirst = (rows: LikedRow[]) => [...rows].sort((a, b) => (b.addedAt ?? "").localeCompare(a.addedAt ?? ""));
  const sp = {
    me: async () => ({ id: "me" }),
    myPlaylistsAll: async () => [],
    savedTracksHead: async () => ({ total: rawTotal(), topAddedAt: spotify.kept[0]?.addedAt ?? null }),
    // Two a page, so a like is found on the first page and the rest is never read. A whole-list
    // read (lane 71812's fill, merged by lane 71758) asks by offset; one starting at 0 counts as
    // the whole-list read `full` counted when it was one savedTracks call.
    savedTracksPage: async (cursor: string | null) => {
      calls.pages++;
      if (cursor && /[?&]offset=0(&|$)/.test(cursor) && db.rows.length > 0) calls.full++;
      const at = cursor ? Number(/offset=(\d+)/.exec(cursor)?.[1] ?? cursor) : 0;
      const next = at + 2 < spotify.kept.length ? String(at + 2) : null;
      // topAddedAt: raw item 0's added_at, which converge/final's client reports with each page.
      return { tracks: spotify.kept.slice(at, at + 2).map(track), total: rawTotal(), next, topAddedAt: spotify.kept[0]?.addedAt ?? null };
    },
    savedTracks: async () => {
      calls.full++;
      return spotify.kept.map(track);
    },
  } as unknown as FakeSp;
  const write = (rows: LikedRow[], total: number, top: string | null) => {
    db.rows = newestFirst(rows);
    db.total = total;
    db.top = top;
    db.synced = new Date().toISOString();
  };
  const store = {
    storePlaylists: async () => {},
    getMeId: async () => "me",
    getPlaylistSnapshots: async () => new Map(),
    readSavedRows: async () => [...db.rows],
    getLikedSignals: async () => ({ total: db.total, topAddedAt: db.top }),
    getSavedSyncedAt: async () => db.synced,
    // converge/final's signature (db.ts storeSavedTracks): Spotify's count and top ride in signals.
    storeSavedTracks: async (all: Track[], opts: { signals?: { total: number; topAddedAt: string | null } } = {}) => {
      const sig = opts.signals ?? { total: all.length, topAddedAt: all[0]?.addedAt ?? null };
      write(all.map((t) => ({ trackId: t.id, addedAt: t.addedAt ?? null })), sig.total, sig.topAddedAt);
      return all.length;
    },
    storeSavedDiff: async (ups: Track[], dels: string[], total: number, top: string | null) => {
      const keep = db.rows.filter((r) => !dels.includes(r.trackId) && !ups.some((u) => u.id === r.trackId));
      write([...ups.map((t) => ({ trackId: t.id, addedAt: t.addedAt ?? null })), ...keep], total, top);
      return ups.length + dels.length;
    },
    getLikedFill: async () => db.fill,
    storeLikedFillPage: async (ups: Track[], dels: string[], fill: LikedFill, done: boolean) => {
      const keep = db.rows.filter((r) => !dels.includes(r.trackId) && !ups.some((u) => u.id === r.trackId));
      const rows = [...ups.map((t) => ({ trackId: t.id, addedAt: t.addedAt ?? null })), ...keep];
      if (done) {
        write(rows, fill.total, fill.top);
        db.fill = null;
      } else {
        db.rows = newestFirst(rows);
        db.fill = fill;
      }
      return ups.length + dels.length;
    },
    recomputeUniqueSongCount: async () => {},
    maybeRecomputeAllTimeStats: async () => {},
    setLibrarySyncedAt: async () => {},
    setLibraryListedAt: async () => {},
  } as unknown as FakeStore;
  return { sp, store, spotify, calls, db };
}

describe("a library scan over a Liked list with one dropped item", () => {
  it("the first scan pages to the end and records Spotify's count; a quiet scan reads nothing more", async () => {
    const h = harness([row(3), row(2), row(1)]);
    await syncLibrary(h.sp, h.store);
    expect(h.db.total).toBe(4);
    const pages = h.calls.pages;
    await syncLibrary(h.sp, h.store);
    expect(h.calls.pages).toBe(pages);
    expect(h.calls.full).toBe(0);
  });

  it("an unlike reads the whole list once, records Spotify's count, and the next quiet scan reads nothing", async () => {
    const h = harness([row(5), row(4), row(3), row(2), row(1)]);
    await syncLibrary(h.sp, h.store);
    h.spotify.kept = h.spotify.kept.filter((r) => r.trackId !== "t2");
    await syncLibrary(h.sp, h.store);
    expect(h.calls.full).toBe(1);
    expect(h.db.total).toBe(5); // 4 kept + 1 dropped; the kept count (4) before
    const pages = h.calls.pages;
    await syncLibrary(h.sp, h.store);
    expect(h.calls.full).toBe(1);
    expect(h.calls.pages).toBe(pages);
  });

  it("each new like after that is one page, not the whole list", async () => {
    const h = harness([row(3), row(2), row(1)]);
    await syncLibrary(h.sp, h.store);
    for (const i of [4, 5, 6]) {
      h.spotify.kept.unshift(row(i));
      await syncLibrary(h.sp, h.store);
    }
    expect(h.calls.full).toBe(0);
    expect(h.db.rows.map((r) => r.trackId)).toEqual(["t6", "t5", "t4", "t3", "t2", "t1"]);
    expect(h.db.total).toBe(7);
  });
});
