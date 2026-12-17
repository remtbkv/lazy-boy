// Home's list out of the history payload (den-home.tsx, "Days from memory"): which views the
// payload answers, and the all-time list grouped out of it. Pure, so the decision "does this
// click fetch" is known-answer tested (lane 71031, finding 70992-5: COMMON.md:44 "Switching days
// is instant: no route change, no fetch").

import type { TrackStats } from "@/lib/db";
import { iso, type HistoryPayload, type MemoryDays } from "@/lib/history-days";

/** The cap allTimePlaysAction passes to getAllTimePlays (history-actions.ts), so the derived
 *  list and the server's hold the same number of songs. */
export const ALL_TIME_LIMIT = 300;

/** The all-time list out of the payload: what readAllTimePlays (db.ts) returns for the same
 *  plays. Like it, every play the payload holds counts, catalog (backfill) plays included (the
 *  payload is already NOT_SKIPPED); the source is the latest non-catalog play's, else the latest
 *  play's (SELECT_TRACK's source pick); the order is plays DESC, lastPlayed DESC, name ASC
 *  (binary, as SQLite compares), capped at `limit`. Rows group by song identity where the server
 *  groups by track id, the difference the derived days already carry (den-home.tsx). */
export function buildAllTime(hist: HistoryPayload, limit: number = ALL_TIME_LIMIT): TrackStats[] {
  const byKey = new Map<string, TrackStats>();
  // Songs whose source already came from a non-catalog play.
  const realSource = new Set<string>();
  // Plays arrive newest-first: the first play seen for a song sets lastPlayed, each later one
  // pushes firstPlayed back.
  for (const [t, minute, src, catalog] of hist.plays) {
    const track = hist.tracks[t];
    if (!track) continue;
    const [name, artist, img, alb, durationMs] = track;
    const key = `${artist.toLowerCase()}\n${name.toLowerCase()}`;
    const played = iso(minute);
    const source = src >= 0 ? (hist.sources[src] ?? null) : null;
    const hit = byKey.get(key);
    if (hit) {
      hit.plays += 1;
      hit.firstPlayed = played;
      if (catalog !== 1 && !realSource.has(key)) {
        realSource.add(key);
        hit.source = source;
      }
      continue;
    }
    if (catalog !== 1) realSource.add(key);
    byKey.set(key, {
      // The identity is the id, as on the derived days: the payload carries no track ids.
      id: key,
      name,
      artist,
      uri: "",
      album: alb >= 0 ? (hist.albums[alb] ?? null) : null,
      albumImage: img >= 0 ? (hist.images[img] ?? null) : null,
      durationMs: durationMs || null,
      plays: 1,
      lastPlayed: played,
      firstPlayed: played,
      source,
    });
  }
  return [...byKey.values()]
    .sort(
      (a, b) =>
        b.plays - a.plays ||
        b.lastPlayed.localeCompare(a.lastPlayed) ||
        (a.name < b.name ? -1 : a.name > b.name ? 1 : 0),
    )
    .slice(0, limit);
}

/** A view's rows out of memory, or null when the click has to fetch: the payload hasn't
 *  loaded, or it's the payload's own newest day (which can be short the last few minutes; that
 *  day is the one den-home's `cache` always holds, because the server rendered it and the
 *  refresh keeps it current). All time answers from `allTime` (buildAllTime) once the payload
 *  is in: the server's list rides the slow marker too (db.ts getAllTimePlays), so it is never
 *  fresher than the payload, which the refresh patches as plays land. */
export function rowsFromMemory(
  mem: MemoryDays | null,
  allTime: TrackStats[] | null,
  day: string,
): TrackStats[] | null {
  if (day === "all") return mem && allTime;
  if (!mem?.newest || day >= mem.newest) return null;
  return mem.rows.get(day) ?? [];
}

/** The view a refresh asks refreshHistoryAction for rows of (den-home.tsx doRefresh's `want`):
 *  none while searching (the search owns its result set) or on a pinned past day (frozen
 *  history), "latest" on the newest day, and "all" only while memory cannot answer All time
 *  (`allTimeInMemory`): once it can, the server's list rides the slow marker and would replace
 *  the patched payload's on screen (lane 71225, finding 71204-3). */
export function refreshWant(
  view: string,
  latestDay: string | null,
  searching: boolean,
  allTimeInMemory: boolean,
): "all" | "latest" | null {
  if (searching) return null;
  if (view === "all") return allTimeInMemory ? null : "all";
  return view === latestDay ? "latest" : null;
}

/** The rows the table shows for `view`: All time follows the payload's list (buildAllTime) once
 *  it is in, so a patch re-renders it and server rows already in `tracks` (a click or refresh
 *  that set out before the payload landed) do not replace it; every other view shows `tracks`. */
export function shownRows(
  view: string,
  allTime: TrackStats[] | null,
  tracks: TrackStats[],
): TrackStats[] {
  return view === "all" && allTime ? allTime : tracks;
}
