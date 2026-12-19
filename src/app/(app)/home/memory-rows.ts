// Home's day lists out of the history payload, one day at a time (multi-user PLAN §9.2, lazy days; lane 71487).
// [Lane 71601's port onto mu/deploy-p4a: main's memory-rows.ts also holds buildAllTime, refreshWant and shownRows
// (lane 70992 and later), which this line does not have. Only lazyDays, its DayLookup and rowsFromMemory (read with
// allTime null here) are here.]

import type { TrackStats } from "@/lib/db";
import { buildDay, type HistoryPayload } from "@/lib/history-days";

/** The days as den-home reads them: one day's grouped rows and per-play rows (undefined for a day with no
 *  plays) and the payload's newest local day. buildDays' MemoryDays is one; lazyDays below is the one Home uses. */
export type DayLookup = {
  rows: { get(day: string): TrackStats[] | undefined };
  playRows: { get(day: string): TrackStats[] | undefined };
  newest: string | null;
};

/** buildDays' answers, built one day at a time and only when asked (multi-user PLAN §9.2, lazy days): a day is
 *  buildDay's run of that day's plays, kept once built. Same answers as buildDays(hist, offsetMin), so callers of
 *  rowsFromMemory keep theirs. The offset is fixed when the lookup is made, as buildDays fixes it for every day
 *  at once. */
export function lazyDays(
  hist: HistoryPayload,
  offsetMin: number = -new Date().getTimezoneOffset(),
): DayLookup {
  const built = new Map<string, { rows: TrackStats[]; playRows: TrackStats[] } | null>();
  const day = (d: string) => {
    let hit = built.get(d);
    if (hit === undefined) {
      const got = buildDay(hist, d, offsetMin);
      // A day with no plays is absent from buildDays' maps, so den-home falls back to the server's rows.
      hit = got.playRows.length > 0 ? got : null;
      built.set(d, hit);
    }
    return hit;
  };
  // buildDays' `newest`: the first play whose track resolves, catalog plays left out.
  const first = hist.plays.find(([t, , , catalog]) => hist.tracks[t] && catalog !== 1);
  return {
    rows: { get: (d) => day(d)?.rows },
    playRows: { get: (d) => day(d)?.playRows },
    newest: first ? new Date((first[1] + offsetMin) * 60000).toISOString().slice(0, 10) : null,
  };
}

/** A view's rows out of memory, or null when the click has to fetch: the payload hasn't
 *  loaded, or it's the payload's own newest day (which can be short the last few minutes; that
 *  day is the one den-home's `cache` always holds, because the server rendered it and the
 *  refresh keeps it current). All time answers from `allTime` (buildAllTime) once the payload
 *  is in: the server's list rides the slow marker too (db.ts getAllTimePlays), so it is never
 *  fresher than the payload, which the refresh patches as plays land. */
export function rowsFromMemory(
  mem: DayLookup | null,
  allTime: TrackStats[] | null,
  day: string,
): TrackStats[] | null {
  if (day === "all") return mem && allTime;
  if (!mem?.newest || day >= mem.newest) return null;
  return mem.rows.get(day) ?? [];
}
