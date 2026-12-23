// The day lists Home derives from the history payload, extracted from den-home so the
// grouping logic is a pure, known-answer-testable function (2026-08-19 audit wave 3 —
// this derivation carried several of the audit's subtlest findings, and a pure module is
// the only way to pin them with executed tests). No React, no network, no globals except
// the timezone offset, which callers may inject.

import type { TrackStats } from "@/lib/db";

/** The history payload's wire shape. Kept as tuples for size — see db.ts readHistoryIndex
 *  for what each slot means. */
export type HistoryPayload = {
  images: string[];
  albums: string[];
  sources: string[];
  /** [name, artist, image, album, durationMs] — durationMs is 0 when unknown. */
  tracks: [string, string, number, number, number][];
  /** [track, minute, source, catalog?, listenedS?] — the fourth slot is 1 on a catalog (backfill) play. A play
   *  merged from the monthly segments (history-segments.ts) is [t, m, s, 0, listenedS], with the seconds
   *  listened in the fifth slot; the single body's real plays stay three slots. */
  plays: [track: number, minute: number, source: number, catalog?: 0 | 1, listenedS?: number][];
};

export type MemoryDays = {
  rows: Map<string, TrackStats[]>;
  /** One row PER PLAY, newest first, per-play source — the phone's day list shows a song
   *  again for each play instead of a count (Rem, 2026-08-13). Includes the newest day:
   *  the refresh patches new plays into the payload, so it stays current. */
  playRows: Map<string, TrackStats[]>;
  /** The local day of the newest play in the payload. Days strictly older than this are fully
   *  covered; that day itself may be missing the last few minutes (the payload rebuilds at
   *  most every 10 min — db.ts's slow marker), so it is left to the server path. */
  newest: string | null;
};

/** The one width Home asks dailyStatsAction for (every day there is), and the only one it
 *  answers (multi-user PLAN §6.6): each distinct width was a fresh scan and a new cache entry. */
export const DAILY_STATS_DAYS = 100_000;

/** Epoch minutes (what the payloads carry) → the ISO string the formatters take. */
export function iso(minute: number): string {
  return new Date(minute * 60000).toISOString();
}

export function buildDays(
  hist: HistoryPayload,
  // Minutes to ADD to UTC, i.e. the same number TimezoneCookie writes for the server to
  // use. Defaults to the runtime's current offset; tests inject a fixed one.
  offsetMin: number = -new Date().getTimezoneOffset(),
): MemoryDays {
  // Domain: local days in the years 0000-9999 (stored minutes are Date.parse of Spotify's played_at). Outside
  // it toISOString writes an expanded year, so the key is "+YYYYYY-MM" or "-YYYYYY-MM", a month, and keys stop
  // sorting as dates (finding 71011-1).
  const localDay = localDayOf(offsetMin);
  // The memo buildDay reads, so a later buildDay on this payload does not walk every play again (Codex review
  // item 14: one source lookup per merged generation).
  const { rows, playRows } = collectDays(hist, memoLatestSources(hist), 0, hist.plays.length, localDay);
  // Plays arrive newest-first, so each day's per-play list is already newest-first.
  // `newest` from the first play whose track REF RESOLVES — an unresolvable head play
  // named a frontier day the payload holds no rows for (wave-3 suite, C).
  const firstResolved = hist.plays.find(([t, , , catalog]) => hist.tracks[t] && catalog !== 1);
  return { rows, playRows, newest: firstResolved ? localDay(firstResolved[1]) : null };
}

/** One local day's rows and per-play rows, equal to buildDays(hist, offsetMin)'s `rows.get(day)` and
 *  `playRows.get(day)` (empty for a day with no plays), built from that day's plays alone (multi-user PLAN §9.2,
 *  lazy days). Plays arrive newest-first, so the day is one contiguous run, found by binary search on its minute
 *  bounds. The "From" rule needs each song's newest play overall: that map is built once per payload on the
 *  first call (one pass over every play) and reused while the payload's plays and tracks are the same arrays. */
export function buildDay(
  hist: HistoryPayload,
  day: string,
  offsetMin: number = -new Date().getTimezoneOffset(),
): { rows: TrackStats[]; playRows: TrackStats[] } {
  const m0 = Date.parse(`${day}T00:00:00Z`) / 60000 - offsetMin;
  const start = firstBelow(hist.plays, m0 + 1440);
  const end = firstBelow(hist.plays, m0);
  const got = collectDays(hist, memoLatestSources(hist), start, end, localDayOf(offsetMin));
  return { rows: got.rows.get(day) ?? [], playRows: got.playRows.get(day) ?? [] };
}

/** The first index whose minute is below `bound`, in plays ordered newest first (plays.length: none). */
function firstBelow(plays: HistoryPayload["plays"], bound: number): number {
  let lo = 0;
  let hi = plays.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (plays[mid][1] < bound) hi = mid;
    else lo = mid + 1;
  }
  return lo;
}

function localDayOf(offsetMin: number): (minute: number) => string {
  const offMs = offsetMin * 60000;
  return (minute) => new Date(minute * 60000 + offMs).toISOString().slice(0, 10);
}

// The "From" a day row shows is the song's most recent play OVERALL, not its last play that
// day: SELECT_TRACK's source subquery (db.ts) is not filtered to the day, and TrackStats
// says so in as many words. Reproduced rather than corrected, because the alternative is the
// same day reading differently depending on which path produced its rows — and the first
// seconds of every visit are still the server's. Plays arrive newest-first, so the first one
// seen for a song is its latest. (Checked against getPlaysByDay over all 69 days in the
// store, 2026-08-11: per-day source instead of this disagreed on 66 of them.)
// Keyed by IDENTITY, not track index: payloads can hold one song under two Spotify ids,
// and an index-keyed map gave each id-half its own "latest" — the rule says the SONG's
// most recent play overall (wave-3 independent suite, B; same defect class as T2.5).
// Catalog plays (the fourth slot, db.ts NOT_BACKFILL) are not listening: getPlaysByDay and
// the day strip leave them out, and SELECT_TRACK's source pick sorts them last. Every loop
// below skips them; they stay in the payload for search.
function latestSources(hist: HistoryPayload): Map<string, number> {
  const latestSource = new Map<string, number>();
  for (const [t, , src, catalog] of hist.plays) {
    if (catalog === 1) continue;
    const track = hist.tracks[t];
    const key = track ? `${track[1].toLowerCase()}\n${track[0].toLowerCase()}` : null;
    if (key !== null && !latestSource.has(key)) latestSource.set(key, src);
  }
  return latestSource;
}

const latestMemo = new WeakMap<HistoryPayload["plays"], { tracks: HistoryPayload["tracks"]; map: Map<string, number> }>();
function memoLatestSources(hist: HistoryPayload): Map<string, number> {
  const hit = latestMemo.get(hist.plays);
  if (hit && hit.tracks === hist.tracks) return hit.map;
  const map = latestSources(hist);
  latestMemo.set(hist.plays, { tracks: hist.tracks, map });
  return map;
}

/** The grouped rows and per-play rows of plays[from, to), by local day. */
function collectDays(
  hist: HistoryPayload,
  latestSource: Map<string, number>,
  from: number,
  to: number,
  localDay: (minute: number) => string,
): { rows: Map<string, TrackStats[]>; playRows: Map<string, TrackStats[]> } {
  const days = new Map<string, Map<string, TrackStats>>();
  const playRows = new Map<string, TrackStats[]>();
  for (let i = from; i < to; i++) {
    const [t, minute, playSrc, catalog] = hist.plays[i];
    const track = hist.tracks[t];
    if (!track || catalog === 1) continue;
    const [name, artist, img, alb, durationMs] = track;
    const day = localDay(minute);
    {
      // The per-play row: this play's own time and its own context.
      let list = playRows.get(day);
      if (!list) playRows.set(day, (list = []));
      const played = iso(minute);
      list.push({
        // The per-play list position disambiguates dual-id plays of one song in one
        // minute — identity@minute alone collided as a React key (wave-3 suite, D).
        id: `${artist.toLowerCase()}\n${name.toLowerCase()}@${minute}#${list.length}`,
        name,
        artist,
        uri: "",
        album: alb >= 0 ? (hist.albums[alb] ?? null) : null,
        albumImage: img >= 0 ? (hist.images[img] ?? null) : null,
        durationMs: durationMs || null,
        plays: 1,
        lastPlayed: played,
        firstPlayed: played,
        source: playSrc >= 0 ? (hist.sources[playSrc] ?? null) : null,
      });
    }
    let rows = days.get(day);
    if (!rows) days.set(day, (rows = new Map()));
    const key = `${artist.toLowerCase()}\n${name.toLowerCase()}`;
    const played = iso(minute);
    const hit = rows.get(key);
    if (hit) {
      // Plays arrive newest-first, so the row was created from the day's LAST play — its time
      // is already right, and every later play can only push firstPlayed back.
      hit.plays += 1;
      hit.firstPlayed = played;
      continue;
    }
    const src = latestSource.get(key) ?? -1;
    rows.set(key, {
      // The identity IS the id here: the payload carries no track ids (it is joined on
      // identity — db.ts), and the only thing the day list uses `id` for is the React key.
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
      source: src >= 0 ? (hist.sources[src] ?? null) : null,
    });
  }
  const rows = new Map<string, TrackStats[]>();
  for (const [day, byKey] of days) {
    rows.set(
      day,
      [...byKey.values()].sort(
        (a, b) => b.plays - a.plays || b.lastPlayed.localeCompare(a.lastPlayed),
      ),
    );
  }
  return { rows, playRows };
}
