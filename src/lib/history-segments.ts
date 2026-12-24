// The history in monthly segments (multi-user PLAN §9.1, P3; lane 71479's PLAN_LANES.md, "P3"): the wire types
// the segment route serves and db.ts builds, the manifest Home's server render reads beside the Home payload, the
// merge of the segments into today's HistoryPayload, and which segments the browser must fetch. Pure: no React,
// no network, no store, so the browser and db.ts both import it.
//
// A segment is one UTC month of real, NOT_SKIPPED plays (`YYYY-MM`), or every catalog (backfill) play
// (`catalog`). Each body interns its own tables, as readHistoryIndex does for the single body, so a month can be
// built, cached and stored on its own.
import type { HistoryTrack } from "@/lib/db";
import type { HistoryPayload } from "@/lib/history-days";
import { HISTORY_SEGMENT_SHAPE } from "@/lib/search-shape";

export const SEGMENT_CATALOG = "catalog";

/** One play of a segment: its tracks row, the UTC minute it ended, its "From" (an index into `sources`, -1 for
 *  none) and `listenedS`, the seconds from its start to that minute (play-day.ts startBackSec; 0 for a NULL
 *  listened_ms or a catalog play). */
export type SegmentPlay = [track: number, minute: number, source: number, listenedS: number];

/** A segment body. `v` is `<epoch>.<version>`, `n` the manifest's play count when the body was built (every play
 *  row of the segment, skipped ones included, so it can exceed `plays.length`). */
export type HistorySegment = {
  v: string;
  u: string;
  seg: string;
  n: number;
  images: string[];
  albums: string[];
  sources: string[];
  tracks: HistoryTrack[];
  plays: SegmentPlay[];
};

/** Each segment's key, version and play count, months newest first and `catalog` last. */
export type HistoryManifest = { epoch: string; segments: [segment: string, v: number, n: number][] };

/** A segment the browser holds: its body's `v`, `seg` and `n`, and the shape token of the record it sits in. */
export type StoredSegment = { seg: string; v: string; n: number; shape: string };

/** The UTC month (`YYYY-MM`) of an epoch minute: the segment a real play at that minute belongs to. */
export function segmentOfMinute(minute: number): string {
  return new Date(minute * 60000).toISOString().slice(0, 7);
}

/** A segment key the route accepts: a `YYYY-MM` month or `catalog`. */
export function isSegmentKey(s: string): boolean {
  return s === SEGMENT_CATALOG || /^\d{4}-(0[1-9]|1[0-2])$/.test(s);
}

/** The segments to fetch, in the manifest's order: those with no stored record, a stored version other than
 *  `<epoch>.<version>`, another shape, or a stored `n` other than the manifest's (a missed insert bump). */
export function planSegmentFetch(manifest: HistoryManifest, stored: readonly StoredSegment[]): string[] {
  const held = new Map(stored.map((s) => [s.seg, s]));
  return manifest.segments
    .filter(([seg, v, n]) => {
      const s = held.get(seg);
      return !s || s.v !== `${manifest.epoch}.${v}` || s.shape !== HISTORY_SEGMENT_SHAPE || s.n !== n;
    })
    .map(([seg]) => seg);
}

/** The segments as one HistoryPayload, the form buildEntries and the day lists read: one table set, plays by
 *  minute descending, equal minutes in each segment's order with month segments before `catalog`. A month play
 *  becomes `[t, m, s, 0, listenedS]`, a catalog play `[t, m, s, 1]`.
 *
 *  Tracks are interned by identity (lower(artist) + lower(name)) in the merged play order, each identity's fields
 *  taken from its newest play, as readHistoryIndex builds the single body; images, albums and sources are
 *  re-interned through the strings they resolve to. So on one snapshot the merge equals the single body's tables
 *  and plays, apart from the widened slots. A play whose track index does not resolve in its segment is dropped. */
export function mergeSegments(segments: readonly HistorySegment[]): HistoryPayload {
  const ordered = [...segments].sort((a, b) => {
    const ca = a.seg === SEGMENT_CATALOG;
    const cb = b.seg === SEGMENT_CATALOG;
    if (ca !== cb) return ca ? 1 : -1;
    return a.seg < b.seg ? 1 : a.seg > b.seg ? -1 : 0;
  });
  const all: { s: HistorySegment; p: SegmentPlay; catalog: boolean }[] = [];
  for (const s of ordered) {
    const catalog = s.seg === SEGMENT_CATALOG;
    for (const p of s.plays) all.push({ s, p, catalog });
  }
  // Array.prototype.sort is stable, so equal minutes keep the order built above.
  all.sort((a, b) => b.p[1] - a.p[1]);

  const images = interner();
  const albums = interner();
  const sources = interner();
  const tracks: HistoryTrack[] = [];
  const at = new Map<string, number>();
  const pick = (table: string[], i: number) => (i >= 0 ? (table[i] ?? null) : null);
  const plays: HistoryPayload["plays"] = [];
  for (const { s, p, catalog } of all) {
    const tr = s.tracks[p[0]];
    if (!tr) continue;
    const [name, artist, img, alb, durationMs] = tr;
    const key = `${artist.toLowerCase()}\n${name.toLowerCase()}`;
    let t = at.get(key);
    if (t === undefined) {
      at.set(key, (t = tracks.length));
      tracks.push([name, artist, images.put(pick(s.images, img)), albums.put(pick(s.albums, alb)), durationMs]);
    }
    const src = sources.put(pick(s.sources, p[2]));
    plays.push(catalog ? [t, p[1], src, 1] : [t, p[1], src, 0, p[3]]);
  }
  return { images: images.values, albums: albums.values, sources: sources.values, tracks, plays };
}

// db.ts's interner: -1 for a missing or empty string, else the string's first index.
function interner() {
  const values: string[] = [];
  const seen = new Map<string, number>();
  return {
    values,
    put(v: string | null): number {
      if (v == null || v === "") return -1;
      const hit = seen.get(v);
      if (hit !== undefined) return hit;
      seen.set(v, values.length);
      return values.push(v) - 1;
    },
  };
}
