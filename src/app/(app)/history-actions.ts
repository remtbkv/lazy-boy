"use server";

import { unstable_rethrow } from "next/navigation";
import { afterResponse } from "@/lib/after-response";
import { requireActionUser, RetryableAuthError } from "@/lib/require-user";
import { forUser, ledgerAdd, type DayStats, type StoredPlaylist, type TrackStats, type UserStore } from "@/lib/db";
import { DAILY_STATS_DAYS } from "@/lib/history-days";
import { DELTA_ROWS } from "@/lib/history-patch";
import type { HistoryManifest } from "@/lib/history-segments";
import { tzOffsetMinutes } from "@/lib/tz";
import { ALL_TIME_LIMIT } from "@/app/(app)/home/memory-rows";
import { allowUserCall, SEARCH_PLAYS_LIMIT } from "@/lib/user-bucket";

// Listen-history data actions for Home — DB reads only; from Phase 3 that includes
// refreshHistoryAction (below), which used to harvest. Every one of them returns personal data, so each
// gates first: the layout already redirects anyone without a session, but an action is a
// public endpoint and has to check for itself. The gate is requireActionUser's (PLAN §5.1,
// §5.4): a session whose grant is gone is refused here as on the pages, and the store it
// hands back is the gated user's.
async function gated(): Promise<UserStore | null> {
  const user = await requireActionUser();
  return "uid" in user ? forUser(user.uid) : null;
}

// The reads' gate. A signed-out caller still gets nothing, but an UNAVAILABLE gate (the identity
// check could not run: a store blip) throws: an empty answer there read as an empty day (cached,
// and persisted for older days), "No songs match" and a dock stuck on "Loading your playlists…",
// while every caller already treats a rejection as the failure it is (restore + toast, the
// search's failure text, the dock's Retry). Finding 7806-1.
async function gatedRead(): Promise<UserStore | null> {
  const user = await requireActionUser();
  if ("uid" in user) return forUser(user.uid);
  if (user.retry) throw new RetryableAuthError();
  return null;
}

export type DockData = {
  /** `mine` lets Subtract offer in-place removal only on playlists you own. */
  playlists: (StoredPlaylist & { mine: boolean })[];
  backupPref: boolean;
  /** `null` = never synced; `undefined` = not known yet (dock-loader's placeholder only). */
  syncedAt: string | null | undefined;
};

/** Everything the action dock's panels need. Deliberately NOT part of the page's server
 *  render: it's ~180 playlist rows that nothing on first paint needs (only a panel, once you
 *  open one), so blocking the first byte on it was pure waste. Fetched in the background
 *  right after mount instead. */
export async function dockDataAction(): Promise<DockData> {
  const store = await gatedRead();
  if (!store) return { playlists: [], backupPref: false, syncedAt: null };
  const [playlists, meId, backupPref, syncedAt] = await Promise.all([
    store.getStoredPlaylists(),
    store.getMeId(),
    store.getCleanBackupPref(),
    store.getLibrarySyncedAt(),
  ]);
  return {
    playlists: playlists.map((p) => ({ ...p, mine: !!meId && p.ownerId === meId })),
    backupPref,
    syncedAt,
  };
}

/** Tracks for one local day — the client caches per day, so each day costs one call. */
export async function dayTracksAction(day: string): Promise<TrackStats[]> {
  const store = await gatedRead();
  if (!store) return [];
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return [];
  const tz = await tzOffsetMinutes(store);
  return store.getPlaysByDay(day, tz);
}

/** Older day stats — the strip starts with the recent window and extends on demand. Only the
 *  width Home sends (PLAN §6.6): any other is refused before a read. */
export async function dailyStatsAction(days: number): Promise<DayStats[]> {
  const store = await gatedRead();
  if (!store || days !== DAILY_STATS_DAYS) return [];
  const tz = await tzOffsetMinutes(store);
  return store.getDailyStats(tz, DAILY_STATS_DAYS);
}

/** Most-played all-time — fetched on demand when the All time view is opened. */
export async function allTimePlaysAction(): Promise<TrackStats[]> {
  const store = await gatedRead();
  if (!store) return [];
  return store.getAllTimePlays(ALL_TIME_LIMIT);
}

export type HistoryRefresh = {
  ok: boolean;
  added: number;
  daily: DayStats[];
  allTime: { plays: number; durationMs: number; since: string | null };
  /** The day the returned tracks belong to — resolved server-side, so a "latest" request
   *  lands on the correct day even when the local date has just rolled over. */
  day: string | null;
  tracks: TrackStats[] | null;
  /** The plays the store holds that the client's index is missing (newest first), so the
   *  client can patch its in-memory search index instantly — the server payload only rebuilds
   *  every 10 min (db.ts, the slow marker). An indexed read bounded by the delta. */
  newPlays: TrackStats[] | null;
  /** More plays are newer than the client's held minute than one refresh carries
   *  (HISTORY_DELTA_MAX): `newPlays` is null and the client refetches the history payload. */
  historyBehind?: boolean;
  /** Home's segment manifest, read after the delta (so every play the delta carries is inside the versions it
   *  names), when the client asks for it (a tab catching up) and whenever `historyBehind`: Home replaces the
   *  segments whose version or count moved, which the minute patch cannot reconcile (a late insert below the held
   *  head, a play ruled skipped, a renamed track; lane 71486, Codex review item 12). */
  manifest?: HistoryManifest;
};

// The most plays one refresh hands back as a delta. The minute it counts from comes from the
// browser, so the read stays bounded; a gap past it is answered by refetching the payload.
const HISTORY_DELTA_MAX = 1000;
const minuteOf = (r: TrackStats) => Math.floor(Date.parse(r.lastPlayed) / 60000);
/** The refresh's strip: the first paint's 14 days (db.ts HOME_DAILY_DAYS). */
const REFRESH_STRIP_DAYS = 14;

const NO_REFRESH: HistoryRefresh = {
  ok: false,
  added: 0,
  daily: [],
  allTime: { plays: 0, durationMs: 0, since: null },
  day: null,
  tracks: null,
  newPlays: null,
};

/** Re-read what's on screen from the user's store.
 *
 *  It calls nobody (multi-user PLAN §7.6, decision 15): it used to harvest recently-played on
 *  every call, with no debounce, from every open tab, and was one more concurrent writer of
 *  the derived state. The cron's tick stores each play within about two minutes of its end;
 *  until it does, the browser's provisional row (optimistic-play.ts, handoff.ts) stands in.
 *  `added` is always 0 now; the delta in `newPlays` carries whatever the tick stored.
 *
 *  `want` is the view the client is currently showing, so a single round-trip refreshes the
 *  strip, the all-time totals AND the visible rows:
 *    "latest"  — following the newest day (resolved server-side, so a midnight rollover
 *                moves you onto the new day instead of stranding you on yesterday)
 *    "all"     — the all-time list
 *    null      — a pinned past day (frozen history — the rows cannot change, so don't refetch
 *                them) or an active search
 *  `days` is the strip's width on the client, and is no longer read: the strip comes back at
 *  REFRESH_STRIP_DAYS, and den-home keeps the held cards older than its oldest (keepOlderCards,
 *  lib/day-strip.ts, finding 7919-1). Read at the client's width, a strip left at "See all" re-read every play on
 *  each refresh, 22,130 rows on a 7,376-play store by sqld's count against 6,008 at 14 (lane
 *  71738 row 3, finding 4). */
export async function refreshHistoryAction(
  want: "latest" | "all" | null,
  _days: number,
  // The newest play minute the client's in-memory search index already holds. The delta
  // returned in `newPlays` is computed against THIS: a play the cron tick stored seconds
  // earlier is missing from the client's index until then.
  sinceMinute: number | null = null,
  // Whether to answer with the segment manifest too (HistoryRefresh.manifest).
  wantManifest = false,
): Promise<HistoryRefresh> {
  // A refused caller gets the empty answer rather than a redirect mid-render.
  const store = await gated();
  if (!store) return NO_REFRESH;
  try {
    // This fires every 120 s from an open tab, twice per track change and on visibility, so
    // it is the term an open tab contributes. Only this action's own bounded head/delta check
    // is charged here — the strip, the day and the all-time list below are ledgered under
    // their own readers, and counting them twice would hide a real residual. It is charged
    // the rows its reads returned (finding 70146-7: a flat 5 under-charged the steady-state
    // 50-row read), so the charge waits for those reads to settle, and is made whether they
    // succeed or fail, as it was before them.
    let deltaRows = 0;
    const readNewest = async (limit: number) => {
      const rows = await store.searchHistory("", limit);
      deltaRows += rows.length;
      return rows;
    };
    const charge = () => afterResponse(() => ledgerAdd("history_refresh", deltaRows));
    let historyBehind = false;
    // The plays the client's index is missing, for its instant search patch.
    // searchHistory with an empty query is "newest N plays, one row each" via
    // idx_plays_played_at, bounded by the delta, never a scan. The steady-state cost is the
    // 1-row head check plus a re-read of up to 50 rows: the boundary minute is inclusive
    // (below), so the 50-row read runs whenever the client holds the newest minute, not only
    // when there is a delta.
    const newPlaysRead = (async (): Promise<TrackStats[] | null> => {
      if (sinceMinute == null) return null;
      const head = await readNewest(1);
      const newest = head[0] ? Math.floor(Date.parse(head[0].lastPlayed) / 60000) : null;
      // `>=` on the boundary minute, not `>`: a second play landing in the SAME minute
      // the client already holds was strictly-greater-filtered out of every delta and
      // stayed missing until the next cold payload (audit 2026-08-19, T2.5). The client
      // patch dedupes on (identity, minute), so re-delivering the boundary is free; it
      // counts per key, so a replay of the same song in that minute still lands (8026-3).
      if (newest == null || newest < sinceMinute) return null;
      // DELTA_ROWS: Home reads a delta shorter than it as every play at minutes >= since (history-patch.ts,
      // 71783-F7).
      let rows = await readNewest(DELTA_ROWS);
      // A full 50 whose oldest row is still at or after the held minute may have cut off
      // older plays the client lacks: a Home tab hidden for hours catches up with ONE
      // refresh, then holds the patched payload's newest minute, so plays below the 50 were
      // never asked for again (finding 8026-4, lane 8057). Read on to the ceiling; past it,
      // tell the client to refetch the payload instead.
      if (rows.length === DELTA_ROWS && minuteOf(rows[DELTA_ROWS - 1]) >= sinceMinute) {
        rows = await readNewest(HISTORY_DELTA_MAX);
        if (rows.length === HISTORY_DELTA_MAX && minuteOf(rows[rows.length - 1]) >= sinceMinute) {
          historyBehind = true;
          return null;
        }
      }
      const fresh = rows.filter((r) => minuteOf(r) >= sinceMinute);
      return fresh.length > 0 ? fresh : null;
    })();
    void newPlaysRead.then(charge, charge);
    // After the delta's reads, so the versions cover every play it carries. A failed read answers no manifest:
    // Home keeps the one it has.
    const manifestRead = newPlaysRead
      .catch(() => null)
      .then(() => (wantManifest || historyBehind ? store.getHistoryManifest() : undefined))
      .catch(() => undefined);
    const tz = await tzOffsetMinutes(store);
    const [daily, allTime, newPlays, manifest] = await Promise.all([
      store.getDailyStats(tz, REFRESH_STRIP_DAYS),
      store.getAllTimeStats(),
      newPlaysRead,
      manifestRead,
    ]);
    const day =
      want === "latest"
        ? (daily[0]?.day ?? null)
        : want === "all"
          ? "all"
          : null;
    const tracks =
      day === "all"
        ? await store.getAllTimePlays(ALL_TIME_LIMIT)
        : day
          ? await store.getPlaysByDay(day, tz)
          : null;
    return { ok: true, added: 0, daily, allTime, day, tracks, newPlays, historyBehind, ...(manifest ? { manifest } : {}) };
  } catch (e) {
    // A missing/expired session throws a redirect — let it through rather than reporting it
    // as a failed sync.
    unstable_rethrow(e);
    return NO_REFRESH;
  }
}

/** Full-history search (name or artist, SQL LIKE) — every play as its own row,
 *  newest first; the client groups per song/artist.
 *
 *  This is now the FALLBACK path: matching normally happens in the browser against
 *  /api/search/{library,history}. It still runs while those are in flight (or if both failed
 *  to load), so the box is never dead — narrower, though, since it only knows the history. */
export async function searchPlaysAction(query: string): Promise<TrackStats[]> {
  const store = await gatedRead();
  if (!store) return [];
  const q = query.trim();
  if (!q) return [];
  // An unindexable LIKE per call: ten a minute per user per instance (PLAN §6.6).
  if (!allowUserCall("search-plays", store.uid, Date.now(), SEARCH_PLAYS_LIMIT.limit, SEARCH_PLAYS_LIMIT.windowMs)) return [];
  return store.searchHistory(q, 500);
}
