"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { ArrowDown, ArrowUp, ChevronDown } from "lucide-react";
import type { DayStats, TrackStats } from "@/lib/db";
import { clockTime, exactTimeShort, formatDuration, timeAgo } from "@/lib/format";
import { switchSide } from "@/lib/switch-side";
import { holdOpensMenu } from "@/lib/touch-hold";
import { cn } from "@/lib/utils";
import { searchPerfEnabled, startSearchProbe, type IndexStatus } from "@/lib/search-perf";
import { DELTA_ROWS, patchHistoryPayload } from "@/lib/history-patch";
import { DAILY_STATS_DAYS, iso, type HistoryPayload } from "@/lib/history-days";
import { manifestKey, readHomeMemo, writeHomeMemo } from "./home-memo";
import { entriesFromSet, setBody, setOk, type SetBody } from "./search-set";
import { matchSongs, recencyOrder, tier } from "./song-match";
import {
  foldHandoff,
  handoffBeaconMeta,
  handoffPredToken,
  handoffRun,
  judgeFinished,
  type HandoffFold,
  type HandoffTrack,
} from "@/lib/handoff";
import { hanFold } from "@/lib/han-fold";
import { useTabReset } from "@/lib/tab-reset";
import {
  persistableDay,
  settleDayClick,
  settlePayloads,
  type DaySettle,
} from "@/lib/home-recovery";
import { SearchPair, SegmentHistory } from "@/lib/search-pair";
import type { HistoryManifest } from "@/lib/history-segments";
import { keepOlderCards, refreshWindowStart } from "@/lib/day-strip";
import { addDays, dayStartSec, finishedPlayDay, playStartSec, runtimeZone, type DayZone } from "@/lib/play-day";
import { toast } from "@/lib/toast";
import { addPlay, bumpToday, mergeSongsMax, mintBase, openDays, PROVISIONAL_TTL_MS, reconcilePlays, type Provisional } from "@/lib/optimistic-play";
import { recordAppEvent } from "@/lib/metrics-client";
import { historyOk, idbKV, libraryOk, PayloadCopy, readStoredCopy, slotFor, writeStored } from "@/lib/search-cache";
import { IdentityTrackMenu } from "@/components/identity-track-menu";
import { useNowPlaying } from "@/components/now-playing-context";
import { useUid } from "@/components/user-context";
import { userStorageName } from "@/lib/user-storage";
import { ambientGapMs, onSyncReply, syncIntervalMs, trackChangeRefresh } from "@/lib/budget/sync-interval";
import { home } from "@/lib/copy/home";
import { usePhone, useSearchMode } from "../use-search-mode";
import {
  allTimePlaysAction,
  dailyStatsAction,
  dayTracksAction,
  refreshHistoryAction,
  searchPlaysAction,
} from "../history-actions";
import { DayCards } from "./day-cards";
import { lazyAllTime, lazyDays, refreshWant, rowsFromMemory, shownRows } from "./memory-rows";

import { SearchIsland } from "../search-island";

// Sorting for the day / all-time list. The sort keys ARE the table's columns, so the column
// headers are the control — no separate dropdown restating them (see the header row below).
// Every column sorts; `length` and `source` came free once the headers became the affordance.
type Sort = "recent" | "plays" | "title" | "artist" | "album" | "length" | "source";
const DEFAULT_DIR: Record<Sort, "asc" | "desc"> = {
  recent: "desc",
  plays: "desc",
  title: "asc",
  artist: "asc",
  album: "asc",
  length: "desc",
  source: "asc",
};
function compareTracks(a: TrackStats, b: TrackStats, sort: Sort): number {
  switch (sort) {
    case "recent":
      return a.lastPlayed.localeCompare(b.lastPlayed);
    case "plays":
      return a.plays - b.plays || a.lastPlayed.localeCompare(b.lastPlayed);
    case "title":
      return a.name.localeCompare(b.name);
    case "artist":
      return a.artist.localeCompare(b.artist);
    case "album":
      return (a.album ?? "").localeCompare(b.album ?? "");
    case "length":
      return (a.durationMs ?? 0) - (b.durationMs ?? 0);
    case "source":
      // Unattributed rows ("(queued)") sort together at the end rather than under "".
      return (a.source ?? "￿").localeCompare(b.source ?? "￿");
  }
}

// A day row's "From" is the play CONTEXT — where the listen actually started (playlist,
// album, "(queued)") — NOT the playlists the song happens to live in. Rem, 2026-08-12:
// membership answers a different question, and the place that asks it is search (an
// expanded result's "In …" line, off entry.playlists). A membership list here also made
// every row read as a wall of playlist names.

// ---- The searchable set ------------------------------------------------------------------
// One song, merged from the two search payloads (db.ts, "The client-side search payloads").
// A song is in here if it sits in a playlist, in Liked Songs, or in the listen history — so
// the box searches the LIBRARY, and `plays` being empty is a fact about the song ("never
// played"), not a loading state. Everything a result row renders is on this object before the
// first keystroke: nothing is fetched per query, and nothing fills in late.
//
// `key` is the song's IDENTITY — lower(artist) + "\n" + lower(name) — which is how the two
// payloads are joined. Not the track id: Spotify hands the same song a different id in a
// playlist than in recently-played, so an id join marks songs you play constantly as never
// played (db.ts has the count). `fn`/`fa` are the match forms of the name/artist — lower-cased
// and Han-folded (han-fold.ts) once at load, so a keystroke is one String.includes per song
// (13,464 in playlists or Liked Songs, plus the 496 played ones that are in neither) over
// strings already in the form the query is folded into.
/** `catalog` marks a catalog (backfill) play, the history payload's fourth slot: not listening
 *  (db.ts NOT_BACKFILL), so a day-scoped search drops it as Home's day lists do. */
type Play = { minute: number; source: string | null; catalog?: true; listenedS?: number };
type Entry = {
  key: string;
  name: string;
  artist: string;
  image: string | null;
  album: string | null;
  /** Playlists the song is in, by name. Empty for a song known only from the history. */
  playlists: string[];
  /** Newest first. Empty = never played — but only trustworthy when the history payload
   *  actually loaded; see `playsKnown`. */
  plays: Play[];
  /** The lower-cased, Han-folded name/artist — what a query is matched against, so
   *  `再见只是陌生人` finds the library's `再見只是陌生人` (han-fold.ts). */
  fn: string;
  fa: string;
};

// One search result: a song with all its plays collapsed behind it (expandable), or an artist
// with their totals — expandable too, into the songs of theirs this library holds.
type SongGroup = { kind: "song"; entry: Entry };
type ArtistGroup = {
  kind: "artist";
  /** Folded artist name — the group's identity, so one artist spelled in both scripts is one
   *  row rather than two. */
  key: string;
  artist: string;
  image: string | null;
  songs: number;
  plays: number;
  last: number | null;
  /** Their songs, played first / most recent first. What the row expands into. */
  entries: Entry[];
};

/** The wire shapes. Kept as tuples for size — see db.ts for what each slot means. */
type LibraryPayload = {
  images: string[];
  albums: string[];
  playlists: string[];
  tracks: [string, string, number, number, number[]][];
};
// HistoryPayload/buildDays live in src/lib/history-days.ts (pure, known-answer tested).

// How many results a query may show. A one-letter query matches thousands of songs and the
// only cost left is DOM: every one of them is already in memory, matched and ranked. What is
// dropped is reported under the list rather than silently truncated.
const MAX_RESULTS = 400;
const SEARCH_DEBOUNCE_MS = 120;

// Of those, the rows painted at first, and how many more each time the sentinel under the list
// scrolls into view (multi-user PLAN §9.2): a keystroke mounts 50 rows, not up to 400.
export const RESULT_PAGE = 50;
/** The painted window of one result list, keyed by what produced it (mode, query, day scope). */
export type ResultWindow = { key: string; painted: number };

/** The rows of `groups` to paint: the window's count while its key is `key`, else the first page. */
export function shownResults<T>(groups: T[], w: ResultWindow, key: string): T[] {
  return groups.slice(0, w.key === key ? w.painted : RESULT_PAGE);
}

/** The window once the sentinel has scrolled into view: one page more, at most `count`. */
export function growWindow(w: ResultWindow, key: string, count: number): ResultWindow {
  const painted = w.key === key ? w.painted : RESULT_PAGE;
  return { key, painted: Math.min(count, painted + RESULT_PAGE) };
}
// A row the handoff added for a play within ±1.5 s of the skip bar (optimistic-play.ts).
const isPending = (t: object): boolean => "pending" in t && t.pending === true;

const NO_FALLBACK = { key: "", rows: [] as TrackStats[], failed: false };

/** "12 songs" / "1 song". */
const songsText = (n: number) => home(n === 1 ? "HM77" : "HM78", { n: n.toLocaleString() });
const playsText = (n: number) => home(n === 1 ? "HM79" : "HM80", { n: n.toLocaleString() });


// The payload requests (fetchPayload: a 200 is not a payload this build can read, a body naming
// another user is no body, the signed-out 401 clears) and their revalidation against the
// browser's copy live in search-cache.ts (PayloadCopy).

/** Run `cb` when the main thread is idle: where the payloads are parsed and merged once their bodies land, so the
 *  work never competes with hydration (multi-user PLAN §9.2). A zero timer where requestIdleCallback is missing
 *  (Safari): the bodies land after a network round trip, past the first paint. */
function onIdle(cb: () => void): void {
  const w = window as Window & {
    requestIdleCallback?: (cb: () => void, o?: { timeout: number }) => number;
  };
  if (w.requestIdleCallback) w.requestIdleCallback(() => cb(), { timeout: 2000 });
  else setTimeout(cb, 0);
}

/** Merge the two payloads into the searchable set. Either may be missing — each payload is
 *  self-contained, so the library alone gives songs with no play data and the history alone
 *  gives exactly what this box used to search. */
export function buildEntries(lib: LibraryPayload | null, hist: HistoryPayload | null): Entry[] {
  const entries: Entry[] = [];
  const at = new Map<string, number>();
  const add = (name: string, artist: string, image: string | null, album: string | null) => {
    const key = `${artist.toLowerCase()}\n${name.toLowerCase()}`;
    const hit = at.get(key);
    if (hit !== undefined) return entries[hit];
    at.set(key, entries.length);
    const e: Entry = {
      key,
      name,
      artist,
      image,
      album,
      playlists: [],
      plays: [],
      fn: hanFold(name),
      fa: hanFold(artist),
    };
    entries.push(e);
    return e;
  };
  const pick = (table: string[], i: number) => (i >= 0 ? (table[i] ?? null) : null);

  if (lib) {
    for (const [name, artist, img, alb, pls] of lib.tracks) {
      const e = add(name, artist, pick(lib.images, img), pick(lib.albums, alb));
      for (const p of pls) {
        const n = lib.playlists[p];
        if (n) e.playlists.push(n);
      }
    }
  }
  if (hist) {
    // The history's own art/album only lands on songs the library didn't already describe —
    // for anything in a playlist the library's copy is the one already on screen elsewhere.
    const byIndex = hist.tracks.map(([name, artist, img, alb]) =>
      add(name, artist, pick(hist.images, img), pick(hist.albums, alb)),
    );
    // Plays arrive newest-first and are pushed in order, so each song's list stays that way.
    for (const [track, minute, source, catalog, listenedS] of hist.plays) {
      const play: Play = { minute, source: pick(hist.sources, source) };
      // The seconds it ran, so the day scope files it by its start (scopeToDay).
      if (listenedS) play.listenedS = listenedS;
      // A catalog (backfill) play: search lists it, the day scope drops it (scopeToDay).
      if (catalog === 1) play.catalog = true;
      byIndex[track]?.plays.push(play);
    }
  }
  return entries;
}

/** The search's day scope: an entry's plays narrowed to those filed on the LOCAL day `day` in
 *  `zone` (buildDays' bucket: the day each play started, lib/play-day.ts); an entry with none left
 *  is null. Catalog plays drop out here, as buildDays skips them, so a scoped count matches the
 *  day list; an unscoped search keeps them. */
export function scopeToDay(day: string, zone: DayZone): (e: Entry) => Entry | null {
  const s0 = dayStartSec(day, zone);
  const s1 = dayStartSec(addDays(day, 1), zone);
  return (e) => {
    const plays = e.plays.filter((p) => {
      if (p.catalog) return false;
      const at = playStartSec(p.minute, p.listenedS);
      return at >= s0 && at < s1;
    });
    return plays.length ? { ...e, plays } : null;
  };
}

// ---- Days from memory --------------------------------------------------------------------
// Every day slide used to be a server action (dayTracksAction → getPlaysByDay), cached per day
// on the client. The read itself is small and indexed; what it costs is the trip. The store is
// a self-hosted sqld reached over a Tailscale Funnel, so a query is ~70ms+ before it starts
// running — paid AFTER the click, which is what made walking the strip feel like waiting.
// The neighbour prefetch below hid that for the two adjacent days and nothing else.
//
// The history payload already holds the answer: every play, with the minute it happened, the
// song it belongs to and where it was played from. Grouping those minutes into local days is
// getPlaysByDay's whole job, and doing it here makes EVERY day — not just the two next to you —
// switch inside one frame, with no request at all. The server path stays exactly as it was for
// the seconds before the payload lands (and for the day the payload can't be complete for).
//
// Two things this has to reproduce, or the two paths would disagree on screen:
//   • the DAY BUCKET. Both sides file a play under the local day it STARTED on, read off that
//     instant in the user's zone (lib/play-day.ts; Rem, Dec 23, 2026, call 2 A). Until then the
//     server bucketed with one fixed offset, the `tzoffset` cookie's, applied to every historical
//     play (db.ts localDay, now gone), and this used the same offset so the two agreed with EACH
//     OTHER across a DST change; per-instant local time was the more "correct" bucket and would
//     have put a handful of plays on a different day than the strip counted them under. Both now
//     take it, and the start: the end minute minus the seconds back to it (the segments' fifth slot).
//   • the ROW SHAPE and the initial ORDER: plays DESC then lastPlayed DESC, the order
//     getPlaysByDay returns, so the list's default sort lands on the same sequence whichever
//     path produced it.
//
// It groups by song IDENTITY (lower(artist)+lower(name)), where the server groups by track id.
// That is the payload's join and it is the better answer — a song Spotify re-issued under a
// second id is one row here and two there — but it IS a difference, and it is the one place a
// derived day can legitimately not match the server's. Checked, not assumed: replaying this
// against getPlaysByDay for all 69 days in data/replica.db (2026-08-11) agreed on every row's
// play count, last-played minute, source, album and duration, except for the 18 of 3,025
// played identities that exist under two track ids — and the first version of the source rule
// disagreed on 66 of the 69 days, so the comparison can fail.
// The match rank, tier(), lives in song-match.ts with the songs answer (lane 71793).

// The history half of Home: day strip → list → search island. The greeting and the action
// dock render in the page shell instead, OUTSIDE this component's Suspense boundary, so they
// paint immediately while these (heavier) reads stream in behind a skeleton.
//
// First paint comes from the server's materialized payload; then the full history payload
// loads in the background, and from that moment BOTH halves of this page are answered out of
// memory — a day slide is a regroup of plays already in the browser ("Days from memory"), and
// a query is a substring match over the merged search set. The server action per day survives
// as the fallback for the seconds before the payload lands, with its per-day cache.
export function DenHome({
  daily: initialDaily,
  allTime: initialAllTime,
  initialDay,
  initialTracks,
  manifest = null,
  tz,
}: {
  daily: DayStats[];
  allTime: { plays: number; durationMs: number; since: string | null };
  initialDay: string;
  initialTracks: TrackStats[];
  /** The history segments' manifest (page.tsx); null when its read failed: the single history body then loads. */
  manifest?: HistoryManifest | null;
  /** The browser's UTC offset in minutes (the `tzoffset` cookie, page.tsx): the server's play times render on it. */
  tz: number;
}) {
  const uid = useUid();
  // What this tab built the last time Home was mounted for this user (home-memo.ts, lane 71793): a return to Home
  // starts with it, so search answers and the days group from memory at the first frame, not after the browser's
  // copy is read, the idle wait, the parse and the rebuild. The history comes back only under the same manifest.
  const [memoAtMount] = useState(() => readHomeMemo<Entry>(uid, manifest));
  // ---- Day selection (client cache, one action call per uncached day) ----
  const [daily, setDaily] = useState(initialDaily);
  const [allTime, setAllTime] = useState(initialAllTime);
  const [selected, setSelected] = useState(initialDay);
  const [tracks, setTracks] = useState(initialTracks);
  const [dayPending, setDayPending] = useState(false);
  // Bottom scroll cue for the day list: true while more rows sit below the fold. The fade
  // signals "there's more"; its absence at the end reads clearly as "you're at the bottom".
  const dayScrollRef = useRef<HTMLDivElement>(null);
  const [dayMoreBelow, setDayMoreBelow] = useState(false);
  // Same cue for the search-results box (phone) — its bottom edge sliced rows without it.
  const resScrollRef = useRef<HTMLDivElement>(null);
  const [resMoreBelow, setResMoreBelow] = useState(false);
  const cache = useRef(new Map<string, TrackStats[]>([[initialDay, initialTracks]]));
  const dayReq = useRef(0);
  // The day whose rows are on screen, where a failed day fetch puts the highlight back. It is
  // not `selected` while a click is still loading (8040-1).
  const shownDay = useRef(initialDay);
  /** A refresh moved the strip without the newest day's rows (the effect after doRefresh, finding 71783-F2). */
  const latestRowsBehind = useRef(false);
  /** select() showed the newest day's rows from `cache` while they were behind: refresh once it has rendered. */
  const refreshShown = useRef(false);

  // The history payload once it has landed, and the local days derived from it. One fetch
  // answers both halves of this page: the search box matches against it and the day list is
  // grouped out of it, so after the first second on the page neither one is waiting on the
  // store. A day is grouped only when it is shown or warmed (memory-rows.ts lazyDays, buildDay
  // per day), not every day of the history on each payload or patch (multi-user PLAN §9.2).
  const [history, setHistory] = useState<HistoryPayload | null>(memoAtMount?.history ?? null);
  const memoryDays = useMemo(() => (history ? lazyDays(history) : null), [history]);
  // All time out of the same payload, so its first click is no fetch either (70992-5).
  // Built at its first use (a click on All time, or All time on screen), once per payload: building it on every
  // landing and patch cost the history-ready path ~105 ms at 4x CPU on a repeat open (lane 72717's lab), for a view
  // most opens never show. memory-rows.ts lazyAllTime.
  const memoryAllTime = useMemo(() => (history ? lazyAllTime(history) : null), [history]);
  /** A day's rows (or All time's) out of memory, or null when the payload cannot answer for
   *  that day (memory-rows.ts rowsFromMemory). */
  const fromMemory = (day: string): TrackStats[] | null =>
    rowsFromMemory(memoryDays, day === "all" && memoryAllTime ? memoryAllTime() : null, day);

  // Two performance marks, and nothing else: when this component is on screen with the server's
  // data, and when day slides + search stopped needing the server at all. They are read by a
  // separate collector (anything marked "lb:"); nothing in here reads them back.
  useEffect(() => {
    performance.mark("lb:data-rendered");
  }, []);
  const markedReady = useRef(false);
  useEffect(() => {
    if (!memoryDays || markedReady.current) return;
    markedReady.current = true;
    performance.mark("lb:history-ready");
  }, [memoryDays]);

  // A day two or more days back can never change — once fetched it's frozen history. So persist
  // those to sessionStorage and they survive navigation entirely (no server round-trip on
  // return). Today and yesterday are deliberately NOT persisted: today grows as you listen, and
  // yesterday is where late harvests and the backstop replay land — a persisted copy beat the
  // live payload for the tab's life (burn review 2026-10-03, U2). The store is capped so it
  // can't balloon: this is text only, a few KB a day. Per user: userStorageName(uid, "lb-days").
  const DAY_STORE_MAX = 20;
  // The store is BUILD-STAMPED: sessionStorage survives reloads — including the build-skew
  // reload — so a deploy that changes TrackStats used to hand the new bundle old-shaped rows
  // with no runtime detection (the exact hazard the server's shape tokens exist to close;
  // audit 2026-08-19, T1.7). A build mismatch discards the whole store.
  const DAY_STORE_BUILD = process.env.NEXT_PUBLIC_BUILD_ID ?? "dev";
  useEffect(() => {
    try {
      const raw = sessionStorage.getItem(userStorageName(uid, "lb-days"));
      if (!raw) return;
      const parsed = JSON.parse(raw) as { build?: string; days?: Record<string, TrackStats[]> };
      if (parsed.build !== DAY_STORE_BUILD || !parsed.days) {
        sessionStorage.removeItem(userStorageName(uid, "lb-days"));
        return;
      }
      for (const [day, rows] of Object.entries(parsed.days)) {
        if (!cache.current.has(day)) cache.current.set(day, rows);
      }
    } catch {
      /* storage unavailable / corrupt — just fetch as usual */
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const persistDay = (day: string, rows: TrackStats[]) => {
    // The server's own rule (db.ts FROZEN_AFTER_DAYS): only today-2 and older are frozen.
    if (!persistableDay(day)) return;
    try {
      const raw = sessionStorage.getItem(userStorageName(uid, "lb-days"));
      const parsed = raw
        ? (JSON.parse(raw) as { build?: string; days?: Record<string, TrackStats[]> })
        : null;
      const saved = parsed?.build === DAY_STORE_BUILD && parsed.days ? parsed.days : {};
      saved[day] = rows;
      const keys = Object.keys(saved).sort();
      while (keys.length > DAY_STORE_MAX) delete saved[keys.shift() as string];
      sessionStorage.setItem(
        userStorageName(uid, "lb-days"),
        JSON.stringify({ build: DAY_STORE_BUILD, days: saved }),
      );
    } catch {
      /* quota / unavailable — the in-memory cache still works */
    }
  };

  // Extend the day strip further back (2wk → 4wk → all). The whole daily set is one fast
  // query, so we fetch it ONCE and reveal more by slicing on the client — the chevron and
  // "See all" are then instant after the first press. Fetched on that first press, not at
  // mount: the read walks the whole history, and a mount prefetch paid it on every Home open
  // whether or not the strip was ever extended (22,130 rows on a 7,376-play store by sqld's
  // count; lane 71738 row 4).
  const allDailyPromise = useRef<{ p: ReturnType<typeof dailyStatsAction>; at: number } | null>(
    null,
  );
  const loadAllDaily = () => {
    // Memoized for a minute, not for the component's life: the old forever-memo meant
    // pressing "See all" after an hour of listening replaced the live strip with the
    // mount-time snapshot (audit 2026-08-19, T2.7).
    if (!allDailyPromise.current || Date.now() - allDailyPromise.current.at > 60_000) {
      allDailyPromise.current = { p: dailyStatsAction(DAILY_STATS_DAYS), at: Date.now() };
    }
    return allDailyPromise.current.p;
  };
  const extendDays = async (days: number): Promise<boolean> => {
    let all: DayStats[];
    try {
      all = await loadAllDaily();
    } catch {
      // A rejected action would otherwise stay memoized for 60s AND throw out of the
      // chevron's onClick (wave-3 adversarial review, B2). Clear the memo so the next
      // press retries immediately.
      allDailyPromise.current = null;
      return false;
    }
    if (!all.length) return false;
    // Keep the LIVE head: the snapshot can be up to 60s old, and replacing today's card
    // with it discarded a handoff bump or a just-landed play (wave-2 audit, A18).
    setDaily((cur) => {
      const next = all.slice(0, days);
      // A day Home opened itself is not in the store's set yet (lane 72755): it stays in front.
      const opened = cur.filter((d) => d.day > next[0].day);
      const head = cur[opened.length];
      if (head && next[0].day === head.day && head.plays > next[0].plays) {
        next[0] = head;
      }
      return opened.length ? [...opened, ...next] : next;
    });
    return true;
  };

  // One day into the cache. Shared by the click path and the neighbour prefetch below so a
  // day fetched either way is stored — and persisted — identically.
  const fetchDay = (day: string) =>
    (day === "all" ? allTimePlaysAction() : dayTracksAction(day)).then((rows) => {
      cache.current.set(day, rows);
      persistDay(day, rows);
      return rows;
    });

  const select = (day: string) => {
    if (day === selected) return;
    setSelected(day);
    // Grouped out of the payload in memory: no request, no pending state, this frame. It is
    // deliberately NOT written into `cache` — the payload is the source of truth for these
    // days, and a copy taken now would not see the plays a refresh patches into it later.
    // Checked BEFORE `cache`: a cached copy (fetched, or restored from sessionStorage) can be
    // older than the payload (burn review 2026-10-03, U2).
    // The counter still moves, so a slower server day already in flight can't land on top.
    const mem = fromMemory(day);
    if (mem) {
      dayReq.current++;
      setDayPending(false);
      setTracks(mem);
      shownDay.current = day;
      return;
    }
    const hit = cache.current.get(day);
    if (hit) {
      // Advance the counter here too: without it, a slower server fetch already in flight
      // for the PREVIOUS selection still passed its own guard and overwrote these rows
      // (wave-2 audit, A1 — click All-time, then a cached day: the all-time response
      // landed on the day view).
      dayReq.current++;
      setDayPending(false);
      setTracks(hit);
      shownDay.current = day;
      // The newest day's cached rows are as of the last refresh that ran on it; a refresh since has moved its
      // card without them (finding 71783-F2). One refresh once this selection has rendered brings them up to date.
      if (day === daily[0]?.day && latestRowsBehind.current) refreshShown.current = true;
      return;
    }
    const req = ++dayReq.current;
    setDayPending(true);
    // A failed fetch puts the highlight back on the day whose rows are still on screen —
    // it used to leave the new card lit over the old rows with no message (U1).
    // Except All time in phone search mode: there the strip is the search's scope, and putting a day back would
    // answer every query for that day alone, a day the user did not pick (finding 71783-F5). The scope stays global.
    const keepScope = day === "all" && searchScope;
    const apply = (r: DaySettle<TrackStats[]>) => {
      if (r.kind === "show") setTracks(r.rows);
      if (r.kind === "restore") {
        if (!keepScope) setSelected(r.selected);
        toast.error(home("HM63"));
      }
    };
    fetchDay(day)
      .then(
        (rows) => apply(settleDayClick(req, dayReq.current, day, shownDay, { ok: true, rows })),
        () => apply(settleDayClick(req, dayReq.current, day, shownDay, { ok: false })),
      )
      .finally(() => {
        if (dayReq.current === req) setDayPending(false);
      });
  };

  // Prefetch the two days either side of the one you're on. Day switching was a server round
  // trip per uncached day — 294ms median (229-334, n=8, dev + replica, 2026-08-05), and the
  // dominant term in production is the read itself — paid AFTER the click, which is what made
  // walking the strip feel slow. The neighbours are the days a click is actually going to ask
  // for next, so they're fetched while you're reading the current one and the click becomes a
  // cache hit. Cheap to be wrong: a past day's server-side entry is cached (db.ts "Read
  // caching"), so an unused warm costs one indexed ~90-row read at most, and nothing after.
  const warming = useRef(new Set<string>());
  useEffect(() => {
    const i = daily.findIndex((d) => d.day === selected);
    if (i < 0) return; // "all", or a day the strip hasn't loaded — nothing adjacent to warm
    for (const day of [daily[i + 1]?.day, daily[i - 1]?.day]) {
      if (!day || cache.current.has(day) || warming.current.has(day)) continue;
      // Once the payload is in, every day is already answered from memory — warming one would
      // be a read of the store for rows nothing will ever look at. So this window closes on
      // its own, and what survives is the fallback for the first seconds of a visit.
      if (fromMemory(day)) continue;
      warming.current.add(day);
      void fetchDay(day)
        .catch(() => {
          /* a failed warm is invisible: the click path fetches it again for real */
        })
        .finally(() => warming.current.delete(day));
    }
    // fetchDay/persistDay are re-created every render but close over refs only; listing them
    // would re-run this on every render instead of when the day (or the strip) changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selected, daily]);

  // ---- Search (the whole answer is matched in the browser) -------------------------------
  // Every keystroke used to be a debounced server action running `LIKE '%q%'` over the whole
  // history — unindexable by construction (GOTCHAS: count the rows a query SCANS), so each
  // character paid a round trip plus a full `tracks` scan against remote Turso: 1,904.5ms
  // median (1,382.8-3,132.7), n=7, 2026-08-05, `bench-reads.mjs search`. Matching now runs in
  // this browser, over two payloads fetched once per visit (db.ts, "The client-side search
  // payloads"), so typing costs no network at all.
  //
  // Two things that used to be true are not any more:
  //   • It searched your HISTORY. A song sitting in a playlist you had never played was not in
  //     the index and came back "No songs match" — which is what it was designed to do (the
  //     results were plays) and reads as a bug once you know the song is right there. The
  //     library payload is the fix, and it is why a row now has to say whether it was played.
  //   • Rows appeared first and their numbers arrived a beat later, from one debounced
  //     hydration call per query. Counts, times, the per-play list and the playlists a song
  //     lives in are all in the payloads now, so a row is complete in the frame it appears.
  //
  // What it costs: 43.8ms median (15.8-130.2, n=25, five queries x five reps, in-browser rAF,
  // dev) from the keystroke to the painted frame, against 12.2ms for the old index. The extra
  // is the work that used to happen 900ms later in a second update — matching 13,960 songs
  // instead of 2,959, and painting up to 400 COMPLETE rows instead of 400 stubs. Slower per
  // keystroke, one paint instead of two, and nothing on screen is provisional.
  //
  // The match is a plain case-insensitive substring, per mode: the title in Songs, the artist
  // in Artists — unchanged. What is new is the ORDER: exact, then prefix, then substring, and
  // played before never-played inside each. lib/filter.ts's fuzzyFilter is the other shared
  // matcher and is deliberately not used here: it splits the query into order-independent
  // tokens, which is a wider answer than this box has ever given.
  const [query, setQuery] = useState("");
  const [mode, setMode] = useState<"songs" | "artists">("songs");
  const [expanded, setExpanded] = useState<string | null>(null);
  const searching = query.trim().length > 0;

  // Pressing Home while already on Home clears the search (tab-reset.ts). The songs/artists
  // switch is left alone — it is a setting, not part of the query — and dropping the query is
  // enough to end search mode, which restores the day that was selected before it.
  useTabReset("home", () => {
    setQuery("");
    setExpanded(null);
  });

  // ---- Phone search MODE (Rem's spec, 2026-08-13) ----------------------------------------
  // While the search input is focused OR a query stands, on a phone, search owns the
  // screen: the greeting/dock bands and the app header fold away (den.css) and <main> is
  // pinned to the live visual-viewport height so the results box bottom rides the
  // keyboard's top edge. The day strip STAYS — in this mode it is the scope filter: the
  // strip flips to All-time on entry (a search is global by default), tapping a day
  // narrows the results to songs played that day (answered from the in-memory payload,
  // instantly), and leaving search restores whatever day was selected before.
  const phone = usePhone();
  const [searchFocused, setSearchFocused] = useState(false);
  // The immediate twin of searchFocused: flips false the instant the input blurs, while
  // searchFocused waits out the island's 180ms tap grace — the height driver must move
  // with the keyboard, not with the grace (the checkmark pause, Rem 2026-08-13).
  const [searchKbUp, setSearchKbUp] = useState(false);
  const searchMode = phone && (searchFocused || searching);
  useSearchMode(searchMode, searchKbUp);
  // The strip as the search's scope: phone search mode, and on a computer a standing query, where
  // typing selects All time and clearing the query restores the day before (COMMON.md section 6;
  // Rem's call 12, Dec 23, 2026, 70992-6). The folded bands and the viewport stay phone-only.
  const searchScope = searchMode || searching;
  const prevSel = useRef<string | null>(null);
  useEffect(() => {
    if (searchScope) {
      if (prevSel.current === null) {
        prevSel.current = selected;
        // eslint-disable-next-line react-hooks/set-state-in-effect -- one transition, one flip
        if (selected !== "all") select("all");
      }
    } else if (prevSel.current !== null) {
      const prev = prevSel.current;
      prevSel.current = null;
      // Only restore if the user didn't pick a different scope while searching — a day
      // chosen in search mode is a deliberate place to land.
      if (selected === "all" && prev !== "all") select(prev);
    }
    // select/selected are read at transition time only; re-running on their changes
    // would re-trigger the entry branch mid-mode.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [searchScope]);

  // The payloads are fetched off the render path and then held in memory for the rest of the
  // visit. Persistence across visits is the last good body of each half in IndexedDB
  // (search-cache.ts, STORE_MIGRATION §10), never the browser's HTTP cache: both routes answer
  // `private, no-store`, so that cache holds nothing. On mount the set is built from the stored
  // copy before the network is asked, so a repeat visit can search at once. Each request then
  // sends the copy's ETag as If-None-Match (PayloadCopy): a 304 answers from the copy with no
  // body sent (the library half, unless a playlist changed or the UTC day turned; the history
  // half, unless a play landed), and a 200 replaces the copy (lane 7659, audit F2).
  //
  // The stored copy feeds SEARCH only, never the day list (`history` stays network-only): it can
  // be hours old, and a day derived from it could replace a fresher day the page already holds
  // (today from the server, a day from the session cache). Search results may be minutes stale
  // until the fresh pair lands; the days are never stale.
  // With the segments, a stored segment that matches the page's manifest is as fresh as the
  // server's and counts toward the history half (SegmentHistory.fetch), so a visit whose every
  // segment is stored still reaches history-ready with no request (Codex review item 11); a
  // stored segment of an older version still feeds search only (SegmentHistory.read).
  const [entries, setEntries] = useState<Entry[] | null>(memoAtMount?.entries ?? null);
  /** What the browser's copy held at mount: answers a half the network then fails to deliver. */
  const stored = useRef<{ lib: LibraryPayload | null; hist: HistoryPayload | null }>({
    lib: null,
    hist: null,
  });
  /** The mount's read of the stored library, which fills `stored.lib`: the pair's settles wait for it (search-pair.ts
   *  storedLibRead, lane 72727). */
  const storedLibRead = useRef<Promise<void> | null>(null);
  /** Set once the network pair has built `entries`; a slower IndexedDB read must not undo it. */
  // A set from this tab's memo was built by the network pair too.
  const fresh = useRef(memoAtMount !== null);
  const markIdb = useRef(false);
  /** Set once the stored set record answered (search-set.ts): the stored halves then build no second set. */
  const fromSet = useRef(false);
  // The memo's history, when it came back, is the history half as of the page's manifest: the pair's first
  // history load answers with it instead of a request (fetchHist below, lane 71793 C2).
  const memoHist = useRef<HistoryPayload | null>(memoAtMount?.history ?? null);
  // The manifest `history` was loaded under, for the memo; "" once a refresh moved it (not tracked further).
  const memoManifest = useRef(manifestKey(manifest));
  // Whether `entries` can be trusted about PLAYS. False when the library half loaded and the
  // history half did not: the set then finds songs but knows nothing about listening, and a
  // row that renders "Never played" off it is stating a fact it does not have. Rem hit exactly
  // that on 2026-08-22 — /api/search/history was 500ing (store-fetch.ts) and every artist he
  // had played for months read "Never played".
  const [playsKnown, setPlaysKnown] = useState(memoAtMount?.playsKnown ?? true);
  // When a failed half may be retried. A failed half used to be permanent for the visit —
  // the refs are the idempotence guard, so a null result stuck (the library half until the
  // burn review 2026-10-03, U1). Bounded so a run of keystrokes can't turn one failure into a
  // request loop. The retry window lives in the pair (search-pair.ts).
  const RETRY_MS = 30_000;
  // Where a query would be answered from right now. Only the perf readout reads it.
  const indexStatus = useRef<IndexStatus>(memoAtMount ? "memory" : "fallback");
  // The page's user, for the payload check below, through a ref: loadIndex runs from effects
  // that must not re-run (see its note), and the uid does not change within a page.
  const uidRef = useRef(uid);

  // The pair of payload requests, the retry window and the settle step (search-pair.ts). Created
  // once, by the first effect below (effects run in order, so before any effect that loads or
  // refreshes, and never during render); its callbacks read only refs and state setters.
  const pairRef = useRef<SearchPair<LibraryPayload, HistoryPayload> | null>(null);
  // Each half's browser copy (search-cache.ts PayloadCopy): read on mount, the validator of every
  // request for that half, replaced by each 200. Created with the pair, in the first effect below.
  // With a manifest on the page the history half is the monthly segments (search-pair.ts SegmentHistory, P3, lane
  // 71486): one browser record per segment, the missing or moved ones requested at mount, parsed and merged on idle.
  // Without one (its read failed), the single history body, as before P3.
  const copies = useRef<{
    lib: PayloadCopy<LibraryPayload>;
    hist: PayloadCopy<HistoryPayload> | SegmentHistory;
  } | null>(null);
  const segments = useRef<SegmentHistory | null>(null);
  // The page's manifest, read by the mount effect below (a later render's prop is the same page's).
  const mountManifest = useRef(manifest);
  useEffect(() => {
    // The validators are search-cache.ts's, so a stored body is held to the same checks.
    const kv = idbKV(uidRef.current);
    if (mountManifest.current && !copies.current) {
      segments.current = new SegmentHistory({
        uid: uidRef.current,
        manifest: mountManifest.current,
        kv,
        fetch: (url) => fetch(url),
        idle: onIdle,
      });
    }
    const c = (copies.current ??= {
      lib: new PayloadCopy<LibraryPayload>(kv, slotFor(uidRef.current, "library"), libraryOk),
      hist: segments.current ?? new PayloadCopy<HistoryPayload>(kv, slotFor(uidRef.current, "history"), historyOk),
    });
    const seg = segments.current;
    pairRef.current ??= new SearchPair<LibraryPayload, HistoryPayload>({
      fetchLib: () => c.lib.fetch("/api/search/library", uidRef.current, seg ? onIdle : undefined),
      fetchHist: () => {
        // The memo's history answers the first load once; a later one (moved segments, a retry) asks the network.
        const m = memoHist.current;
        memoHist.current = null;
        if (m) return Promise.resolve(m);
        return seg ? seg.fetch() : (c.hist as PayloadCopy<HistoryPayload>).fetch("/api/search/history", uidRef.current);
      },
      stored: () => stored.current,
      storedLibRead: () => storedLibRead.current,
      // A set built from the browser's copy is already answering; it stays "idb" until this lands.
      onStart: (libStarting) => {
        if (libStarting && indexStatus.current !== "idb") indexStatus.current = "fetching";
      },
      // home-recovery.ts settlePayloads owns the rules: a failed half drops its ref and arms a
      // retry; both failed or both EMPTY → server fallback (an empty set is truthy and used to
      // render "No songs match" for the visit, audit 2026-08-19 T2.6), keeping any earlier
      // successful build; the library half alone cannot answer "have I played this", so it
      // says so rather than rendering its silence as "never".
      // settleWithStored adds the browser's copy: it answers a half the network failed to
      // deliver (the retry still runs for that half).
      onSettle: (s, h, pair) => {
        indexStatus.current = s.status;
        if (!s.build) return;
        fresh.current = true;
        markIdb.current = false;
        setPlaysKnown(s.playsKnown);
        const built = buildEntries(s.lib, s.hist);
        setEntries(built);
        // The pair's settle on both halves: its set is stored for the next visit's mount (search-set.ts).
        if (pair && s.status === "memory") {
          const u = uidRef.current;
          const known = s.playsKnown;
          onIdle(() => void writeStored(idbKV(u), slotFor(u, "set"), null, JSON.stringify(setBody(u, built, known))));
        }
        // The history half also feeds the day list (buildDays). Only set on success: a failed
        // history fetch must leave an earlier payload — and the days derived from it — standing.
        if (h) setHistory(h);
      },
      retryMs: RETRY_MS,
    });
  }, []);

  // Idempotent, and it HAS to be: this is called from an effect that also reads `entries`, so
  // a call that re-attached a handler to the already-resolved requests would rebuild the set,
  // hand back a new array identity, re-run the effect and call this again — a render loop
  // that pins the tab. One handler per pair of requests; a re-fetch only happens after a
  // ref is cleared (new plays landed).
  // A half that failed earlier is allowed one retry per window — otherwise a single 500
  // leaves the whole visit without play data (the 2026-08-22 outage) or without every
  // never-played library song.
  const loadIndex = () => pairRef.current?.load();

  // Opt-in timing readout (lib/search-perf.ts): one console line per query, off unless the
  // `lb-perf` flag is set. Keyed on the query and the mode, not on the data — the search effect below also re-runs when
  // its data lands, and restarting the probe there would mean it never finished. Each keystroke
  // cancels the previous probe: one still waiting logs nothing, one that finished first has
  // logged its line.
  useEffect(() => {
    if (!searchPerfEnabled() || !query.trim()) return;
    return startSearchProbe(query.trim(), indexStatus.current);
  }, [query, mode]);

  // The browser's copy, read on mount, before the idle fetch below is even scheduled to start.
  // Declared above that effect on purpose: effects run in order, so the read is issued first.
  useEffect(() => {
    // Keyed by the page's user, the uid the (app) layout renders: the database is theirs
    // (userStorageName), and a body whose `u` is anyone else's is dropped (readStoredCopy).
    const c = copies.current!;
    // The set the last visit's network pair built, one record (search-set.ts, lane 71793 C4): search answers from
    // it as soon as it is read, with no parse of the halves, merge or build. The halves below are still read, for a
    // half the network then fails to deliver, but build no second set over it.
    void readStoredCopy<SetBody>(idbKV(uidRef.current), slotFor(uidRef.current, "set"), setOk).then((copy) => {
      const b = copy?.body;
      if (!b || fresh.current || indexStatus.current === "idb") return;
      indexStatus.current = "idb";
      markIdb.current = true;
      fromSet.current = true;
      setPlaysKnown(b.k);
      setEntries(entriesFromSet(b));
    });
    const libRead = c.lib.read();
    // The library's copy is in `stored` as soon as it is read, before the history's idle parse: a pair that settles
    // on a history landing with that parse builds with it (lane 72727).
    storedLibRead.current = libRead.then((l) => {
      stored.current = { ...stored.current, lib: l };
    });
    void Promise.all([libRead, c.hist.read()]).then(([l, h]) => {
      stored.current = { lib: l, hist: h };
      // Same rules as the network pair: nothing or nothing but empties → no set from it.
      const s = settlePayloads(l, h);
      if (!s.build || fresh.current || fromSet.current) return;
      indexStatus.current = "idb";
      markIdb.current = true;
      setPlaysKnown(s.playsKnown);
      setEntries(buildEntries(l, h));
    });
    // Mount only; the refs it fills are read by loadIndex.
  }, []);
  // Marked once the stored set is committed, i.e. when search stopped waiting on the network
  // (R3; /usage shows it as `index-idb`). Not made when the network pair got there first.
  useEffect(() => {
    if (!entries || !markIdb.current) return;
    markIdb.current = false;
    performance.mark("lb:index-idb");
  }, [entries]);
  // Marked at a mount that starts with this tab's set (home-memo.ts): search answered from the first frame.
  useEffect(() => {
    if (memoAtMount) performance.mark("lb:index-memo");
  }, [memoAtMount]);
  // What this mount holds, kept for the next one: only a set the network pair built (or this tab's memo), never one
  // built from the browser's copy alone.
  useEffect(() => {
    if (!entries || !fresh.current) return;
    writeHomeMemo<Entry>({ uid, manifest: memoManifest.current, entries, playsKnown, history });
  }, [uid, entries, playsKnown, history]);

  // Fetched on IDLE after Home has painted, not on focus. Focus was too late in the one case
  // that matters: on a cold data cache the server has to build the index (~2.7s against the
  // primary), so the first person to search after a deploy waited that out with the box already
  // in front of them — the "still ~2s" report this whole change was meant to fix. Starting it
  // during the idle gap between the page landing and a hand reaching the search box hides the
  // build entirely. requestIdleCallback so it can never compete with hydration or the first
  // paint; a plain timeout where that doesn't exist (Safari). Focus and the first keystroke
  // stay wired to loadIndex() as backstops — it is idempotent, so whichever fires first wins.
  //
  // It is no longer only the search box that waits on this: the day list derives from the
  // history half too, so this fetch is what ends the page's dependence on the store, whether or
  // not anyone types. Both halves start here — the day list needs one of them, and splitting
  // the start would just move the library's build cost onto the first keystroke again.
  //
  // With the segments (a manifest on the page), both requests start HERE, at mount: the server
  // answers from the Data Cache or one month's rows, and the wait before the first byte was the
  // idle callback's (multi-user PLAN §9.2). What the idle callback protected, hydration, is kept
  // safe by parsing and merging there instead (SegmentHistory, PayloadCopy.fetch's `idle`).
  useEffect(() => {
    if (segments.current) {
      loadIndex();
      return;
    }
    const w = window as Window & {
      requestIdleCallback?: (cb: () => void, o?: { timeout: number }) => number;
      cancelIdleCallback?: (h: number) => void;
    };
    if (w.requestIdleCallback) {
      const h = w.requestIdleCallback(() => loadIndex(), { timeout: 2000 });
      return () => w.cancelIdleCallback?.(h);
    }
    const t = setTimeout(loadIndex, 800);
    return () => clearTimeout(t);
  }, []);

  // The server fallback, for the window before the payloads land (and the case where both
  // failed). Same action the box used before any of this existed, so it is never dead — but it
  // only knows the history, so its answer is the narrower one.
  const [fallback, setFallback] = useState<{ key: string; rows: TrackStats[]; failed: boolean }>(
    NO_FALLBACK,
  );
  // The mode+query in the box right now, checked when a response lands so a slow answer to an
  // old query can never overwrite a newer one. Updated in the effect (which runs on every
  // change), not during render.
  const liveKey = useRef("");

  useEffect(() => {
    const q = query.trim();
    const k = `${mode}:${q}`;
    liveKey.current = k;
    if (!q) return;
    loadIndex();
    // Matched in the browser: no request at all, for any query.
    if (entries) return;
    // This effect re-runs when the answer lands (it reads `fallback`), so without this the
    // answer to a query would schedule the next request for the SAME query — a self-feeding
    // loop. `key` is set on failure too: without it a rejected action left the view on
    // "Searching…" for as long as the page stayed open, which is the regression Rem hit when a
    // stale-shaped cache entry sent every query down this path.
    if (fallback.key === k) return;
    const id = setTimeout(() => {
      searchPlaysAction(q)
        .then((rows) => {
          if (liveKey.current === k) setFallback({ key: k, rows, failed: false });
        })
        .catch(() => {
          if (liveKey.current === k) setFallback({ key: k, rows: [], failed: true });
        });
    }, SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(id);
  }, [query, mode, entries, fallback]);

  // ---- Live refresh: pull new plays from Spotify -----------------------------------------
  // Everything else on this page reads the local store, and the store only grows when
  // something calls Spotify. Nothing on this page did — so a song that finished never
  // appeared in the list, however long you waited or how often you came back. This is the
  // sync that was missing.
  //
  // Three triggers, each catching a case the others can't:
  //   • the now-playing chip changes song → the play that just ENDED is now loggable. Spotify's
  //     recently-played endpoint lags the chip by a beat, so ask once more 4s later.
  //   • the tab becomes visible → you were away; catch up now instead of waiting out a timer.
  //   • a slow interval → covers idle/stopped playback, where neither of the above ever fires.
  const { playing, playingAt } = useNowPlaying();
  const nowPlayingId = playing?.track.id ?? null;
  // What the user is looking at right now, readable from inside an in-flight refresh so a slow
  // response can't overwrite a view they've since moved away from.
  const selRef = useRef(selected);
  useEffect(() => {
    selRef.current = selected;
  }, [selected]);

  const doRefresh = useRef<(force?: boolean, catchUp?: boolean) => Promise<void>>(async () => {});
  // Ordering guard: three independent triggers (track change + its 4s echo, since removed, the 120s
  // interval, visibilitychange) used to run doRefresh concurrently with no sequencing —
  // the slower run could land LAST with staler rows, resurrecting provisionals the faster
  // one had already confirmed (double-count; audit 2026-08-19, T1.9). Last-started wins.
  const refreshRun = useRef(0);
  // Sync throttle: a Spotify recently-played harvest rides every refresh, and the pile of
  // triggers meant ~2 calls per track change plus one per tab-switch — real pressure on the
  // one endpoint with a daily quota (audit 2026-08-19, T2.1). Track changes force through;
  // ambient triggers (interval, visibility) skip if a refresh ran in the last 45s.
  const lastRefreshAt = useRef(0);
  // The last time finish() moved the view onto a day it opened itself: from the strip's first day to
  // today (lane 72755). A refresh of the first day's rows under way then is still of the view.
  const openedFrom = useRef<{ from: string; to: string } | null>(null);
  useEffect(() => {
    doRefresh.current = async (force = false, catchUp = false) => {
      // 45 s normally; under the budget's economy and freeze, /api/sync's interval (sync-interval.ts).
      if (!force && Date.now() - lastRefreshAt.current < ambientGapMs(45_000)) return;
      lastRefreshAt.current = Date.now();
      const run = ++refreshRun.current;
      const at = selected;
      // A pinned past day is frozen history, and a search owns its own result set: in both
      // cases refresh the stats but skip rows we'd only overwrite with identical ones. All time
      // answered from memory is skipped too: the patch below re-renders it (71204-3). An empty
      // strip follows the latest (memory-rows.ts), so the first plays reach the rows (71740 A2).
      const want = refreshWant(selected, daily[0]?.day ?? null, searching, memoryAllTime !== null);
      // Tell the server the newest play minute the in-memory index holds, so it can hand
      // back exactly the plays the index is missing — including ones the cron tick synced
      // (those return added=0 here and would otherwise slip through until the next payload).
      const held = (await pairRef.current?.held()) ?? null;
      // A held body with no plays asks from minute 0, so the first plays a new user's harvest
      // stores reach this tab's search and day list at the next refresh (lane 71740 A3); null,
      // as before, only when nothing is held.
      // Inside the library half's retry window a refetch the pair holds still sends the held head, so after a
      // historyBehind each refresh in that window reads the delta again (the 1-row head, 50 and 1,000 rows, and the
      // manifest), where the dropped half once sent null. Accepted (finding 71631-2, lane 72714, under Rem's Dec 18
      // rule, display first): sending null while held would stop a moved-segments hold patching new plays into
      // search and the day list for that window. tests/lane71610-search-pair-hold-history-in-lib-window.test.ts pins
      // held() answering the held payload there.
      const since = held ? (held.plays[0]?.[1] ?? 0) : null;
      // A tab catching up (visible again) asks for the segment manifest too: what the minute patch
      // below cannot reconcile (a late insert below the held head, a play ruled skipped, a renamed
      // track) moves a segment's version, and the segments that moved are fetched again (Codex
      // review item 12). The answer brings it on historyBehind unasked.
      const seg = segments.current;
      const r = seg && catchUp
        ? await refreshHistoryAction(want, daily.length, since, true)
        : await refreshHistoryAction(want, daily.length, since);
      // More new plays than one delta carries (8026-4), or segments that moved: the history half
      // comes again instead (with the segments, only the moved ones are requested).
      if (seg && r.manifest && seg.setManifest(r.manifest)) {
        memoManifest.current = "";
        pairRef.current?.refetchHistory();
      } else if (r.historyBehind) pairRef.current?.refetchHistory();
      // New plays the index is missing. The server payload only rebuilds every 10 min (the
      // slow marker), so a refetch would come back without them — instead PATCH the copy in
      // memory with the delta, and search knows the play instantly. The next cold load
      // reconciles from the server. Only the history half — the library payload does not
      // move when you listen, which is the whole reason the two are separate.
      // No payload in memory yet (still fetching or failed) — the pair drops the history
      // request and refetches it: the old drop-and-refetch is the right fallback; the
      // ≤10-min-stale copy beats none.
      if (r.newPlays?.length) {
        const newPlays = r.newPlays;
        // A delta shorter than DELTA_ROWS lists every real play at minutes >= since, so a held play there that it no
        // longer lists was ruled skipped after an earlier delta delivered it: the patch drops it from the payload
        // `since` came from (finding 71783-F7).
        const covered = since !== null && newPlays.length < DELTA_ROWS ? since : undefined;
        const p = await pairRef.current?.patchHistory((hist) => {
          const patched = patchHistoryPayload(hist, newPlays, hist === held ? covered : undefined);
          // The delta can re-deliver the boundary minute (the server filters `>=` now);
          // when everything deduped away, `plays` is the same reference — skip the
          // re-render entirely.
          return patched.plays !== hist.plays ? patched : null;
        });
        if (p && p !== "refetch") {
          // This set is fresher than the browser's copy, and the pair's own handler, which
          // says so, may not have run yet (a pair still in flight settles after this, on the
          // patched payload, lane 7643): a late IndexedDB read must not undo it, nor mark
          // index-idb for it.
          fresh.current = true;
          markIdb.current = false;
          setEntries(buildEntries(p.lib, p.hist));
          // Same delta, same object: the derived days re-group off the patched payload, so a
          // play that just landed is in yesterday's rows too if that is where it belongs.
          setHistory(p.hist);
        }
      }
      const view = selRef.current;
      const followed = want === "latest" && openedFrom.current?.from === at && openedFrom.current.to === view;
      if (!r.ok || (view !== at && !followed) || refreshRun.current !== run) return;
      // Fold the still-unconfirmed optimistic plays into the server truth before it hits
      // the screen — otherwise a sync that hasn't caught a play yet would make the row the
      // handoff just added flicker out (optimistic-play.ts owns the confirm/expire rules).
      //
      // ONLY when the response actually carries today's rows (`want === "latest"`).
      // Reconciling against `null` (searching / a pinned past day) meant NOTHING could
      // confirm, so the card rendered server-count + N provisionals — over-counting for
      // the whole TTL; the "all" rows are all-time aggregates, the wrong universe in both
      // directions (audit 2026-08-19, T1.9). Wrong universe → leave the provisionals and
      // the server's own card alone; the next latest-mode refresh reconciles properly.
      // Day-scoped: a provisional minted before local midnight must never be bumped onto
      // the NEW day's card (wave-2 audit, A3) — but ONLY the reconciling branch may drop
      // them: filtering before the split silently discarded provisionals on every
      // searching/past-day refresh, the exact "leave them alone" mode (wave-3 adversarial
      // review, C3).
      const canReconcile = want === "latest" && !!r.tracks;
      const provsAll = provisionalsRef.current;
      const provs = canReconcile ? provsAll.filter((p) => p.day === r.daily[0]?.day) : provsAll;
      const bump =
        canReconcile && provs.length
          ? reconcilePlays(r.tracks ?? [], provs, Date.now())
          : { rows: r.tracks ?? [], remaining: canReconcile ? [] : provsAll };
      // The plays of a day newer than the store's newest: the answer cannot confirm them, and their
      // card is Home's own until the store lists that day (openDays, lane 72755).
      const now = Date.now();
      const unlisted = provsAll.filter((p) => p.day > (r.daily[0]?.day ?? "") && now - p.at <= PROVISIONAL_TTL_MS);
      provisionalsRef.current = canReconcile ? [...bump.remaining, ...unlisted] : bump.remaining;
      // Each re-applied provisional adds its play and its run, as the mint did (70144-4).
      const strip = canReconcile ? bumpToday(r.daily, bump.remaining) : r.daily;
      // The answer is a calendar window, so on a history with days off it holds fewer cards
      // than "Show more days" / "See all" put up: keep the held cards older than its oldest
      // (frozen days, no store read; finding 7919-1). `cur`, not `daily`, so an extend that
      // landed while this refresh was in flight keeps its cards too. An empty answer keeps the
      // held cards older than its window (finding 70155-12).
      const windowStart = refreshWindowStart(new Date(Date.now() - new Date().getTimezoneOffset() * 60000).toISOString().slice(0, 10));
      setDaily((cur) => keepOlderCards(strip, cur, windowStart));
      setDaily((cur) => openDays(cur, unlisted));
      setAllTime(r.allTime);
      // The strip moved; the newest day's rows in `cache` moved with it only when this answer carried them.
      latestRowsBehind.current = !(r.tracks && r.day && r.day === r.daily[0]?.day);
      const rows = r.day === r.daily[0]?.day ? bump.rows : r.tracks;
      if (r.day && rows) cache.current.set(r.day, rows);
      const opened = unlisted.filter((p) => p.day === view);
      if (opened.length || (want === "latest" && !r.day && openedFrom.current?.to === view)) {
        // The opened day is on screen: its rows are Home's own; none once its plays were never listed and
        // the store has no day to go back to (a new user).
        const own = reconcilePlays([], opened, now).rows;
        cache.current.set(view, own);
        setTracks(own);
        shownDay.current = view;
        return;
      }
      if (!r.day || !rows) return;
      // The local day rolled over while the tab sat open — follow it onto the new day instead
      // of leaving you parked on what used to be "today".
      if (r.day !== view) setSelected(r.day);
      setTracks(rows);
      shownDay.current = r.day;
    };
  });

  // A day Home opened leaves the strip when the store never lists its plays (openDays, 10 minutes). The view on it,
  // or the one a search puts back on its way out, goes to the strip's first day, where the next song finished opens
  // today again; a search scoped to it goes back to All time. With no day left (a new user) it stays (lane 72760).
  useEffect(() => {
    const gone = openedFrom.current?.to;
    const head = daily[0]?.day;
    if (!gone || !head || daily.some((d) => d.day === gone)) return;
    openedFrom.current = null;
    if (prevSel.current === gone) prevSel.current = head;
    if (selected === gone) select(searchScope ? "all" : head);
    // The strip losing the day is the one trigger; the rest is read as of that render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [daily]);

  // A refresh asks for the rows of the view on screen only, so one that ran on another day, on All time or during a
  // search moved the Today card and left Today's rows in `cache` behind it (latestRowsBehind). select() sets
  // refreshShown when it shows those rows; the refresh runs here, after the doRefresh above has been re-made for the
  // new selection, so it asks for the latest rows (finding 71783-F2).
  useEffect(() => {
    if (!refreshShown.current) return;
    refreshShown.current = false;
    void doRefresh.current(true);
  }, [selected]);

  // Visible tabs only: the now-playing state is broadcast to every tab (one leader polls,
  // the rest listen), so without this gate N open Home tabs would each run the sync round
  // trip on every track change and every interval tick. A hidden tab does nothing; the
  // visibilitychange handler below catches it up the moment it's looked at again.
  useEffect(() => {
    if (document.visibilityState !== "visible") return;
    // Track changes force through the sync throttle (this is the just-finished play the
    // shortcut exists for). One refresh: the 4s echo that covered Spotify's recently-played lag
    // went with lane 71734 R6, since the action harvests nothing (history-actions.ts) and the
    // tick stores the play up to 2 minutes later, so the echo could not see it either. Under the
    // budget's economy and freeze it waits out /api/sync's interval (sync-interval.ts).
    return trackChangeRefresh(
      () => void doRefresh.current(true),
      () => lastRefreshAt.current,
      () => document.visibilityState === "visible",
    );
  }, [nowPlayingId]);

  // ---- The play handoff: bar → today's list, same update ----
  // The client watched the song play; when it leaves the bar (track change or stop) it can
  // appear in today's list immediately — no waiting for the sync round trip. Gated on the
  // store's own skip rule (handoff.ts judgeHandoff): a song counts when it was CURRENT for at
  // least 40% of its length (30 s when the length is unknown), so a skip never gets a row. A
  // run within 1.5 s of that bar mints a PENDING row, which the store may rule a skip and never
  // list; the TTL retracts it (optimistic-play.ts). The refresh that follows (the nowPlayingId
  // effect above) confirms a play against the store within seconds.
  const provisionalsRef = useRef<Provisional[]>([]);
  const [freshKey, setFreshKey] = useState<string | null>(null);
  const freshTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => {
    if (freshTimer.current) clearTimeout(freshTimer.current);
  }, []);
  // The song on the bar as Home observed it (handoff.ts HandoffTrack; foldHandoff keeps it).
  // Its seenAt is stamped by PLAYING observations only: a song paused at 9 PM and swapped at
  // 12:30 AM used to read as "seen 6s ago" and mint a 3.5-hour-late play (audit 2026-08-19,
  // T1.2). The album NAME rides along so a finished song lands with its Album column filled.
  const lastPlayingRef = useRef<HandoffTrack | null>(null);
  // When the last song this tab watched stopped being current. The next song cannot have
  // started before it; a seek before our first look would otherwise date its start earlier.
  const lastChangeAtRef = useRef<number | null>(null);
  // The window that instant lies in when no answer dated it (handoff.ts lastChangeSpan).
  const lastChangeSpanRef = useRef<[number, number] | null>(null);
  // A song first seen after nothing was playing starts at that instant, as the store's run does
  // (handoff.ts, call 1 A), which holds only while this tab watched the whole empty stretch. A
  // tab that went hidden or came back with nothing on the bar may have missed songs played
  // elsewhere, so the next song starts at its first look instead.
  useEffect(() => {
    const onVisibility = () => {
      if (lastPlayingRef.current) return;
      lastChangeAtRef.current = null;
      lastChangeSpanRef.current = null;
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => document.removeEventListener("visibilitychange", onVisibility);
  }, []);
  // False until the fold's first run, Home's mount: the state the provider holds then is as old
  // as playingAt(), and its progress with it (handoff.ts foldHandoff `held`; lane 7644, F4).
  const foldedRef = useRef(false);
  // The last song this tab finished, for the handoff beacon's `pred`.
  const predIdRef = useRef<string | null>(null);
  useEffect(() => {
    const finish = (f: NonNullable<HandoffFold["finished"]>) => {
      const { p, endedAt } = f;
      const ran = p.startAt === null ? null : handoffRun({ startAt: p.startAt, durationMs: p.durationMs }, endedAt);
      // Every verdict this shortcut reaches is beaconed to client_metrics ("handoff"): the
      // mint happens purely in the browser, so a wrong row on screen is undiagnosable from
      // the store alone — the 2026-08-19 phantom took store archaeology to rule paths out.
      // One event per song change while the tab is open; meta carries the inputs the
      // guards judged. A private-session song's row carries no value: like its meta
      // (handoffBeaconMeta), it keeps only that it was private and how long it played (/privacy).
      const vsEnd = p.endAt === null ? undefined : Date.now() - p.endAt;
      // The track by its id, never its name (handoffBeaconMeta, multi-user PLAN §13.1).
      const verdict = (v: string) =>
        recordAppEvent("handoff", handoffBeaconMeta(v, p, { ran, endedAt, pred: predId, now: Date.now(), vsEndMs: vsEnd }), p.privateSession ? undefined : vsEnd);
      // The guards live in src/lib/handoff.ts (pure, known-answer tested — they killed
      // three separate phantom-play bugs and must never regress silently again).
      const localToday = new Date(Date.now() - new Date().getTimezoneOffset() * 60000)
        .toISOString()
        .slice(0, 10);
      const predId = predIdRef.current;
      predIdRef.current = handoffPredToken(p);
      // The first song finished each day: today has no card, so this play opens it, when the strip's
      // first day is on screen (or the strip is empty) and no search is: there the strip is the search's
      // scope, which a song ending must not move (lane 72760). Until lane 72755 it was the sync's, on
      // screen minutes after it ended.
      const head = daily[0]?.day;
      const opens =
        !searchScope && (head === undefined ? selRef.current !== "all" : head < localToday && selRef.current === head);
      const ruled = judgeFinished(f, Date.now(), head === localToday || opens);
      if (ruled !== "commit" && ruled !== "pending") return verdict(ruled);
      // A play is filed under the local day it started on (lib/play-day.ts, call 2 A): one that
      // started before midnight belongs to yesterday's card, which the sync's refresh brings. The
      // start is the store's (its end less the run it measures), not the instant this tab
      // dated: an idle tab's start from last night would drop the morning's first song (review of
      // lane 72720, item 1).
      if (finishedPlayDay(p.startAt, endedAt, p.durationMs, runtimeZone()) !== localToday) return verdict("no-today");
      // Only mint while the TODAY view is actually on screen (or opens now, above): that's the one universe
      // where `basePlays` (the song's current today-count, confirmation's baseline) is
      // known, and the whole point of the shortcut is instant feedback on the visible
      // list. Off-today/searching, the ~4s refresh covered it (that echo went with lane 71734
      // R6; the refreshes after the tick stores the play cover it now) — minting there was what
      // created the wrong-universe reconcile class (simplicity call, 2026-08-20).
      if (!opens && selRef.current !== localToday) return verdict("not-viewing");
      // Every row of the song, as the confirmation counts: one song can be two rows (8040-2).
      // Counted from the server's last answer when the screen is behind it (a play that ended
      // during a search or on an earlier day; call 21 A, optimistic-play.ts mintBase).
      const base = mintBase(
        opens ? [] : tracks,
        memoryDays?.rows.get(localToday) ?? null,
        provisionalsRef.current.filter((q) => q.day === localToday),
        p.title,
        p.artist,
        Date.now(),
      );
      const basePlays = base.basePlays;
      const nowIso = new Date().toISOString();
      const row = {
        id: p.id,
        name: p.title,
        artist: p.artist,
        uri: `spotify:track:${p.id}`,
        album: p.album,
        albumImage: p.albumImage,
        durationMs: p.durationMs || null,
        plays: 1,
        lastPlayed: nowIso,
        firstPlayed: nowIso,
        source: p.source,
        ...(ruled === "pending" ? { pending: true } : {}),
      };
      verdict(ruled);
      const prov: Provisional = { row, at: Date.now(), day: localToday, basePlays, runMs: ran ?? 0 };
      provisionalsRef.current.push(prov);
      if (opens) {
        const next = addPlay(base.rows ?? [], row);
        cache.current.set(localToday, next);
        dayReq.current++; // a click's answer still on its way is of the day this leaves
        setDayPending(false);
        openedFrom.current = { from: selRef.current, to: localToday };
        shownDay.current = localToday;
        setSelected(localToday);
        setDaily((d) => openDays(d, [prov], base.rows ?? []));
        setTracks(next);
      } else {
        setDaily((d) => bumpToday(d, [prov]));
        setTracks((ts) => {
          // Per song: the server's rows only for a song it counts higher (mergeSongsMax).
          const next = addPlay(base.rows ? mergeSongsMax(ts, base.rows) : ts, row);
          cache.current.set(localToday, next);
          return next;
        });
      }
      setFreshKey(`${row.artist.toLowerCase()}\n${row.name.toLowerCase()}`);
      // Re-armed, not stacked: two commits inside 1.6s used to let the first timer clear
      // the second's highlight early.
      if (freshTimer.current) clearTimeout(freshTimer.current);
      freshTimer.current = setTimeout(() => setFreshKey(null), 1600);
    };
    // The fold (handoff.ts foldHandoff, tested on poll sequences): the answer, its receipt on
    // this tab's clock and when the provider took it → the song on the bar, and the song it
    // ended with the instant it stopped. On mount the held state's sample is its receipt.
    const held = !foldedRef.current;
    foldedRef.current = true;
    const fold = foldHandoff(
      lastPlayingRef.current,
      playing,
      Date.now(),
      lastChangeAtRef.current,
      playingAt(),
      held,
      lastChangeSpanRef.current,
    );
    lastPlayingRef.current = fold.current;
    lastChangeAtRef.current = fold.lastChangeAt;
    lastChangeSpanRef.current = fold.lastChangeSpan;
    if (fold.finished) finish(fold.finished);
    // `daily` is deliberately not a dep: the effect must fire exactly on player movement.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [playing]);

  // A new store's first plays land through the load's /api/sync step (or the next cron tick):
  // while the strip is still empty, each sync reply re-reads the store at once, so they reach
  // the cards and rows without waiting for the 2-minute timer below (lane 71740 A2). Once the
  // strip has a day this does nothing, and the steady state is unchanged. A day Home opened for a
  // play the store has not listed is not the store's first (lane 72755).
  const stripEmpty = useRef(daily.length === 0);
  useEffect(() => {
    stripEmpty.current = daily.every((d) => provisionalsRef.current.some((p) => p.day === d.day));
  }, [daily]);
  useEffect(
    () =>
      onSyncReply(() => {
        if (stripEmpty.current && document.visibilityState === "visible") void doRefresh.current(true);
      }),
    [],
  );

  useEffect(() => {
    // Every 2 minutes, or the longer interval /api/sync last set (the budget's economy, freeze).
    let id: ReturnType<typeof setTimeout>;
    const tick = () => {
      if (document.visibilityState === "visible") void doRefresh.current();
      id = setTimeout(tick, syncIntervalMs());
    };
    id = setTimeout(tick, syncIntervalMs());
    const onVisible = () => {
      // A catch-up: the refresh also brings the segment manifest (doRefresh).
      if (document.visibilityState === "visible") void doRefresh.current(false, true);
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      clearTimeout(id);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, []);

  // Nothing to wait for once the payloads are in: a query is answered by the memo below in the
  // frame it is typed. These two flags describe the fallback path only.
  const answered = fallback.key === `${mode}:${query.trim()}`;
  const searchPending = searching && !entries && !answered;
  // Answered, but with a failure rather than results. Kept distinct from "no results": telling
  // someone their song isn't in their library when the request simply failed is a lie.
  const searchFailed = searching && !entries && answered && fallback.failed;

  // The fallback's play rows folded into the same Entry shape the payloads produce, so the
  // grouping below has one input and the rows render through one code path. Its songs are
  // always played ones (they came out of the history) and it knows no playlists.
  const fallbackEntries = useMemo<Entry[] | null>(() => {
    if (entries || !answered || fallback.rows.length === 0) return null;
    const by = new Map<string, Entry>();
    for (const r of fallback.rows) {
      const key = `${r.artist.toLowerCase()}\n${r.name.toLowerCase()}`;
      let e = by.get(key);
      if (!e) {
        e = {
          key,
          name: r.name,
          artist: r.artist,
          image: r.albumImage,
          album: r.album,
          playlists: [],
          plays: [],
          fn: hanFold(r.name),
          fa: hanFold(r.artist),
        };
        by.set(key, e);
      }
      // One row per play, newest first — the same order the payload's plays arrive in.
      e.plays.push({ minute: Math.floor(Date.parse(r.lastPlayed) / 60000), source: r.source });
    }
    return [...by.values()];
  }, [entries, fallback, answered]);

  // The search-mode day scope: when a day is picked on the strip while searching, results
  // narrow to plays from that LOCAL day. Same day bucket as buildDays (the day each play
  // started, in the user's zone), so the scoped counts agree with the day cards.
  const scopeDay = searchScope && selected !== "all" ? selected : null;

  // Matching, ranking and grouping, all in memory. `total` is what matched before the display
  // cap, so the list can say what it dropped instead of silently truncating.
  const { groups, total } = useMemo<{ groups: (SongGroup | ArtistGroup)[]; total: number }>(() => {
    const none = { groups: [], total: 0 };
    // Folded, like the index: a query typed in either script matches a title stored in the
    // other (han-fold.ts). Latin queries are untouched by the fold.
    const q = hanFold(query.trim());
    const source = entries ?? fallbackEntries;
    if (!q || !source) return none;

    // Scope an entry's plays to the picked day; an entry with none left drops out. The
    // copy keeps `entries` itself untouched — the scope is a view, not a mutation.
    const scope = scopeDay ? scopeToDay(scopeDay, runtimeZone()) : null;

    if (mode === "songs") {
      let hits: Entry[];
      if (scope) {
        // Day-scoped: the scope rewrites each hit's plays, so the order is sorted per query.
        hits = source.filter((e) => e.fn.includes(q)).map(scope).filter((e): e is Entry => e !== null);
        hits.sort(
          (a, b) =>
            tier(a.fn, q) - tier(b.fn, q) ||
            // Played first, most recent first. A song you listen to is the one you meant.
            (b.plays[0]?.minute ?? -1) - (a.plays[0]?.minute ?? -1) ||
            a.name.localeCompare(b.name),
        );
      } else {
        // The same rows in the same order, one pass over the set in recency order, no sort (song-match.ts).
        hits = matchSongs(source, q);
      }
      return {
        groups: hits.slice(0, MAX_RESULTS).map((entry): SongGroup => ({ kind: "song", entry })),
        total: hits.length,
      };
    }

    // Artists: every song by a matching artist folded into one row, so the totals are over the
    // whole artist, not over the songs whose titles happened to match. Keyed on the FOLDED
    // name, so an artist credited in both scripts is one row.
    const byArtist = new Map<string, ArtistGroup>();
    for (const raw of source) {
      if (!raw.fa.includes(q)) continue;
      const e = scope ? scope(raw) : raw;
      if (!e) continue; // nothing played that day — out of a day-scoped answer
      let g = byArtist.get(e.fa);
      if (!g) {
        g = {
          kind: "artist",
          key: e.fa,
          artist: e.artist,
          image: null,
          songs: 0,
          plays: 0,
          last: null,
          entries: [],
        };
        byArtist.set(e.fa, g);
      }
      g.image ??= e.image;
      g.songs += 1;
      g.plays += e.plays.length;
      g.entries.push(e);
      const last = e.plays[0]?.minute ?? null;
      if (last != null && (g.last == null || last > g.last)) g.last = last;
    }
    const artists = [...byArtist.values()];
    for (const g of artists) {
      // Played first, most recently played first — "which of theirs have I actually played"
      // is the question the row expands to answer (Rem, 2026-08-22).
      g.entries.sort(
        (a, b) =>
          (b.plays.length > 0 ? 1 : 0) - (a.plays.length > 0 ? 1 : 0) ||
          (b.plays[0]?.minute ?? -1) - (a.plays[0]?.minute ?? -1) ||
          a.name.localeCompare(b.name),
      );
    }
    artists.sort(
      (a, b) =>
        tier(a.key, q) - tier(b.key, q) ||
        (b.last ?? -1) - (a.last ?? -1) ||
        a.artist.localeCompare(b.artist),
    );
    return { groups: artists.slice(0, MAX_RESULTS), total: artists.length };
  }, [entries, fallbackEntries, mode, query, scopeDay]);
  // The set's recency order is built at idle once the box has focus, so the first keystroke does not pay for it
  // (song-match.ts; kept per set, so a later call is a lookup).
  useEffect(() => {
    if (searchFocused && entries) onIdle(() => recencyOrder(entries));
  }, [searchFocused, entries]);

  // The rows painted of `groups` (RESULT_PAGE at a time). A new query, mode or day scope starts
  // again at the first page; a payload or patch under the same query keeps the window.
  const resultKey = `${mode}\n${query.trim()}\n${scopeDay ?? ""}`;
  const [resultWin, setResultWin] = useState<ResultWindow>({ key: "", painted: RESULT_PAGE });
  const shown = shownResults(groups, resultWin, resultKey);
  const sentinelRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = sentinelRef.current;
    if (!el || shown.length >= groups.length) return;
    // Observed against the viewport, which clips by every scrolling ancestor: the phone's
    // results box or the desktop page. Re-made after each page, so a sentinel still in view
    // once the page has painted asks for the next one.
    const io = new IntersectionObserver(
      (seen) => {
        if (seen.some((e) => e.isIntersecting)) setResultWin((w) => growWindow(w, resultKey, groups.length));
      },
      { rootMargin: "0px 0px 600px 0px" },
    );
    io.observe(el);
    return () => io.disconnect();
  }, [shown.length, groups.length, resultKey]);

  // ---- Right-click menu (search rows + day rows — identity-resolved) ----
  const [ctxMenu, setCtxMenu] = useState<{
    name: string;
    artist: string;
    x: number;
    y: number;
    /** The row's played-from context, when the menu came from a DAY row: "Play from"
     *  offers only that playlist (Rem, 2026-08-16 — not every playlist the song lives
     *  in; that broader list belongs to search rows, which leave this undefined). */
    from?: string | null;
  } | null>(null);
  const showMenu = (name: string, artist: string, from?: string | null) => (x: number, y: number) =>
    setCtxMenu({ name, artist, x, y, from });
  const openMenu =
    (name: string, artist: string, from?: string | null) => (e: React.MouseEvent) => {
      e.preventDefault();
      // Without this, right-clicking a second row while a menu is open let the open
      // menu's window-level contextmenu closer fire on the SAME event — the menu closed
      // instead of moving (wave-2 audit, A12).
      e.stopPropagation();
      showMenu(name, artist, from)(e.clientX, e.clientY);
    };

  // ---- Row selection (Spotify-ported): click or right-click holds a wash on the row so
  // the context menu's target is visible; moves with the next selection, clears on an
  // outside click. Pointer devices only — a phone tap shouldn't flash a selection.
  const [selRow, setSelRow] = useState<string | null>(null);
  const selectRow = (key: string) => {
    if (window.matchMedia("(hover: hover)").matches) setSelRow(key);
  };
  useEffect(() => {
    const onDown = (e: PointerEvent) => {
      const el = e.target;
      if (el instanceof Element && el.closest(".den-rowstate, [data-den-menu], [role='menu'], [role='dialog']"))
        return;
      setSelRow(null);
    };
    document.addEventListener("pointerdown", onDown);
    return () => document.removeEventListener("pointerdown", onDown);
  }, []);

  // ---- Sort (day / all-time list) ----
  const [sort, setSort] = useState<Sort>("recent");
  const [dir, setDir] = useState<"asc" | "desc">("desc");
  // Click a column to sort by it; click the active column again to flip direction. In a
  // table that re-click IS the convention (it was only opaque inside a dropdown), and the
  // arrow on the active header shows the state.
  const sortBy = (key: Sort) => {
    if (key === sort) setDir((d) => (d === "asc" ? "desc" : "asc"));
    else {
      setSort(key);
      setDir(DEFAULT_DIR[key]);
    }
  };

  // All time follows the payload's list once it is in (memory-rows.ts shownRows, 71204-3).
  const viewTracks = shownRows(selected, selected === "all" && memoryAllTime ? memoryAllTime() : null, tracks);
  const dayRows = useMemo(() => {
    const f = dir === "asc" ? 1 : -1;
    return [...viewTracks].sort((a, b) => f * compareTracks(a, b, sort));
  }, [viewTracks, sort, dir]);

  // Phone day view: one row PER PLAY (newest first), not per song with a count — a song
  // played twice appears twice, in its actual slots (Rem, 2026-08-13). Desktop (sortable
  // aggregated table) and the all-time view keep the counted rows; before the payload
  // lands the aggregated server rows stand in.
  const displayRows = useMemo(() => {
    if (!phone || selected === "all") return dayRows;
    // Known, accepted gap: these payload-derived rows don't contain the handoff's
    // provisional (it lives in `tracks`), so on phone a just-finished play appears only
    // when the ~4s refresh patches the payload — a few seconds later than desktop. The
    // per-play-per-row view is worth those seconds (Rem, 2026-08-13).
    return memoryDays?.playRows.get(selected) ?? dayRows;
  }, [phone, selected, memoryDays, dayRows]);

  // Recompute the bottom cues whenever the visible rows change (new day / re-sort /
  // new query) — and, for the results box, when the mode's height animation lands.
  useEffect(() => {
    const el = dayScrollRef.current;
    setDayMoreBelow(!!el && el.scrollHeight - el.clientHeight - el.scrollTop > 2);
    // displayRows, not dayRows: on phone the rendered set is the per-play list, and the
    // scroll cue was derived from the other one.
  }, [displayRows]);
  useEffect(() => {
    const check = () => {
      const el = resScrollRef.current;
      setResMoreBelow(!!el && el.scrollHeight - el.clientHeight - el.scrollTop > 2);
    };
    const raf = requestAnimationFrame(check);
    // The box height glides for ~450ms after keyboard moves; re-check once it settles.
    const t = setTimeout(check, 500);
    return () => {
      cancelAnimationFrame(raf);
      clearTimeout(t);
    };
  }, [groups, searchKbUp]);

  return (
    <>
      <section className="flex min-h-0 flex-1 flex-col gap-4">
        {/* First Home (lane 71715 §1.6): while the account has no recorded play. It reads the
            live day strip as well as the all-time count: the count (P2, db.ts
            ALLTIME_RECOMPUTE_SQL and the accumulator) counts only plays already ruled not skipped
            (skipped = 0), while the strip also counts a play still waiting for its verdict (db.ts
            readDailyStats leaves out only skipped = 1), so the count alone could keep the band up
            after the first sync's plays are on the strip. */}
        {allTime.plays === 0 && daily.length === 0 && (
          <p className="den-home-band shrink-0 text-[13px] sm:text-[0.8125rem] text-muted-foreground">
            {home("HM50")}
          </p>
        )}
        <div className="shrink-0">
          <DayCards
            daily={daily}
            selected={selected}
            allTime={allTime}
            onSelect={select}
            onExtend={extendDays}
          />
        </div>

        {searching ? (
          // Same boxed shell as the day list below: clipping wrapper + inner scroller +
          // a modest bottom fade, so the box's bottom edge never SLICES through a row
          // with the keyboard up (Rem's screenshot, 2026-08-13) — the fade says
          // "continues" the same way the day view's does.
          <div
            className={cn(
              "relative min-h-0 flex-1 overflow-hidden rounded-xl border border-border/60 sm:overflow-visible sm:rounded-none sm:border-0",
              searchPending && "opacity-60 transition-opacity",
            )}
          >
            <div
              // Read by the opt-in perf probe (lib/search-perf.ts) and by nothing else. `query`
              // is what makes a mark attributable: without it a probe cannot tell its own rows
              // from the ones still on screen from the previous keystroke.
              data-search-results=""
              data-query={query.trim()}
              data-rows={shown.length}
              // "1" the rows are complete · "x" the attempt failed, nothing is coming · "0"
              // waiting on the server fallback. On the payload path a row is never partial, so
              // this is "1" from the first frame.
              data-hydrated={searchPending ? "0" : searchFailed ? "x" : "1"}
              // Scrolling the results with the keyboard up dismisses it (the iOS-native
              // gesture); the viewport-tracking mode then grows the box into the freed
              // space. Blur only the search input — not, say, a focused button.
              onTouchMove={() => {
                const el = document.activeElement;
                if (searchMode && el instanceof HTMLInputElement) el.blur();
              }}
              onScroll={(e) => {
                const el = e.currentTarget;
                setResMoreBelow(el.scrollHeight - el.clientHeight - el.scrollTop > 2);
              }}
              ref={resScrollRef}
              className="thin-scroll h-full overflow-y-auto px-2.5 sm:px-0"
            >
              {groups.length === 0 ? (
                <p className="py-10 text-center text-sm text-muted-foreground">
                  {searchPending
                    ? home("HM68")
                    : searchFailed
                      ? home("HM69")
                      : home(mode === "songs" ? (scopeDay ? "HM72" : "HM70") : scopeDay ? "HM73" : "HM71", { query: query.trim() })}
                </p>
              ) : (
                <>
                  <ul className="divide-y divide-border/50">
                    {shown.map((g, i) =>
                      g.kind === "song" ? (
                        <SongResult
                          key={g.entry.key}
                          entry={g.entry}
                          index={i}
                          expanded={expanded === g.entry.key}
                          onToggle={() =>
                            setExpanded((e) => (e === g.entry.key ? null : g.entry.key))
                          }
                          onMenu={openMenu(g.entry.name, g.entry.artist)}
                          onHold={showMenu(g.entry.name, g.entry.artist)}
                          playsKnown={playsKnown}
                        />
                      ) : (
                        <ArtistResult
                          key={g.key}
                          group={g}
                          index={i}
                          expanded={expanded === g.key}
                          onToggle={() => setExpanded((e) => (e === g.key ? null : g.key))}
                          playsKnown={playsKnown}
                        />
                      ),
                    )}
                  </ul>
                  {shown.length < groups.length ? (
                    // Under the painted rows: scrolling it into view paints the next page.
                    <div ref={sentinelRef} aria-hidden className="h-px" />
                  ) : total > groups.length ? (
                    // Never truncate silently: a capped list that says nothing reads as the whole
                    // answer. Typing one more character is the fix, and the count says so.
                    <p className="py-3 text-center text-xs text-muted-foreground/70">
                      {home("HM74", { shown: groups.length.toLocaleString(), total: total.toLocaleString() })}
                    </p>
                  ) : null}
                </>
              )}
            </div>
            {/* Kept small — real estate matters here — and phone-only: desktop results
                never sat under a keyboard. */}
            <div
              className={cn(
                "pointer-events-none absolute inset-x-0 bottom-0 h-10 bg-gradient-to-t from-background to-transparent transition-opacity duration-200 sm:hidden",
                resMoreBelow ? "opacity-100" : "opacity-0",
              )}
            />
          </div>
        ) : (
          // Phone: the song list is BOUNDED — a framed box that scrolls inside itself,
          // with the search pill always visible under it (Rem's iMessage reference,
          // 2026-08-12). The box CLIPS its content (overflow-hidden) so the row divider
          // hairlines and the bottom fade end exactly at the rounded corner instead of
          // peeking past the curve; no surface tint of its own, so the fade (which goes
          // to the page background) can't leave an off-colour patch in the corners.
          // Desktop keeps the open, borderless list.
          <div
            className={cn(
              "min-h-0 flex-1 overflow-hidden rounded-xl border border-border/60 sm:overflow-visible sm:rounded-none sm:border-0",
              dayPending && "opacity-60 transition-opacity",
            )}
          >
            {displayRows.length === 0 ? (
              <p className="py-10 text-center text-sm text-muted-foreground">
                {home("HM51")}
              </p>
            ) : (
              // Fixed-layout table (like the live history table): column widths stay put
              // and long text clips instead of pushing the columns apart. Song + Album take
              // the flexible share; the numeric/time columns are right-aligned and narrow so
              // Length / Plays / Played read as one tight cluster next to From, rather than
              // drifting apart. The box fills the remaining height and scrolls inside; the
              // header stays pinned. No max-height cap any more: with the sort row gone, the
              // list absorbs that reclaimed space instead of leaving a dead gap above the island.
              <div className="relative h-full">
                <div
                  ref={dayScrollRef}
                  onScroll={(e) => {
                    const el = e.currentTarget;
                    setDayMoreBelow(el.scrollHeight - el.clientHeight - el.scrollTop > 2);
                  }}
                  // Indented to the day cards' text, not the tray's outer edge (see
                  // --day-text-inset in den.css). Right edge is unchanged, so From stays
                  // flush with the All-time card.
                  // pr keeps the right-aligned FROM/PLAYED text off the scrollbar.
                  // Phone: the gutters live here (the box clips, it doesn't pad).
                  className="thin-scroll h-full overflow-y-auto pl-2.5 pr-2.5 sm:pl-[var(--day-text-inset)] sm:pr-2"
                >
                <table className="w-full table-fixed text-[15px] sm:text-[0.9375rem]">
                  {/* Phone: no header row at all — column-header sorting is a pointer
                      affordance, and a caps SONG·ARTIST/PLAYS line over a two-column list
                      was desktop furniture adding noise. The default order stands there. */}
                  <thead className="sticky top-0 z-10 hidden bg-background sm:table-header-group">
                    {/* The header row IS the sort control — the sort keys were always just the
                        columns, so a dropdown restating them (in its own full-width row) was
                        redundant. The Song column holds title + artist, so it offers both.
                        Widths: Song takes whatever the others leave, so a wider screen goes to
                        the titles; on the 24" column (den.css, 72rem) Album and From get 1rem
                        each of its extra 8rem (Rem, Dec 22). From a 13" laptop up (xl) Song gives
                        4rem more, so Album starts 4rem further left at every width: Length, Plays
                        and Played keep their text widths with 0.5rem more space each (pr-6 to
                        pr-8), and From takes the other 2.5rem for long playlist names (Rem, Dec 23:
                        "the title thing has way too much spacing"). Phones are unchanged. */}
                    <tr className="border-b border-border/60 text-left text-[11px] sm:text-[0.6875rem] whitespace-nowrap uppercase tracking-wide text-muted-foreground/70">
                      <th className="py-2 pr-4 font-medium">
                        <SortHead k="title" label={home("HM52")} sort={sort} dir={dir} onSort={sortBy} />
                        <span className="px-1.5 text-muted-foreground/40">·</span>
                        <SortHead k="artist" label={home("HM53")} sort={sort} dir={dir} onSort={sortBy} />
                      </th>
                      <th className="hidden w-56 py-2 pr-4 font-medium md:table-cell min-[118.75rem]:w-60">
                        <SortHead k="album" label={home("HM54")} sort={sort} dir={dir} onSort={sortBy} />
                      </th>
                      <th className="hidden w-16 py-2 pr-6 text-right font-medium sm:table-cell xl:w-[4.5rem] xl:pr-8">
                        <SortHead k="length" label={home("HM55")} sort={sort} dir={dir} onSort={sortBy} />
                      </th>
                      <th className="w-14 py-2 pr-6 text-right font-medium xl:w-16 xl:pr-8">
                        <SortHead k="plays" label={home("HM56")} sort={sort} dir={dir} onSort={sortBy} />
                      </th>
                      {/* "Last played" with its arrow is wider than the column: one line, reaching left into
                          the empty gutter beside Plays. The row's nowrap does not reach a th (globals.css
                          sets text-wrap on th), so it wrapped and the table dropped 17 px (lane 72746). */}
                      <th className="hidden w-24 whitespace-nowrap py-2 pr-6 text-right font-medium sm:table-cell xl:w-[6.5rem] xl:pr-8 [&>button]:-ml-6">
                        <SortHead
                          k="recent"
                          label={selected === "all" ? home("HM57") : home("HM58")}
                          sort={sort}
                          dir={dir}
                          onSort={sortBy}
                        />
                      </th>
                      <th className="hidden w-20 py-2 text-right font-medium lg:table-cell xl:w-[7.5rem] min-[118.75rem]:w-[8.5rem]">
                        <SortHead k="source" label={home("HM59")} sort={sort} dir={dir} onSort={sortBy} />
                      </th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-border/50">
                    {displayRows.map((t, i) => {
                      const from = t.source;
                      // The phone's line 2: All time counts a song's plays, a day names the playlist
                      // (each play is its own row there; lane 72776).
                      const phoneFact = selected === "all" ? playsText(t.plays) : from;
                      const rowKey = `${t.id}-${t.lastPlayed}-${i}`;
                      return (
                        <tr
                          key={rowKey}
                          // Without a mouse a tap opens the menu, placed clear of the finger so that a
                          // second tap in the same place lands outside it (lane 72776; placeMenu,
                          // track-context-menu.tsx).
                          onClick={(e) => {
                            if (window.matchMedia("(hover: hover)").matches) selectRow(rowKey);
                            else showMenu(t.name, t.artist, from)(e.clientX, e.clientY);
                          }}
                          onContextMenu={(e) => {
                            selectRow(rowKey);
                            openMenu(t.name, t.artist, from)(e);
                          }}
                          onPointerDown={(e) =>
                            holdOpensMenu(e, (x, y) => {
                              selectRow(rowKey);
                              showMenu(t.name, t.artist, from)(x, y);
                            })
                          }
                          style={{ "--i": i } as React.CSSProperties}
                          className={cn(
                            "den-row den-rowstate max-sm:select-none",
                            selRow === rowKey && "den-rowsel",
                            freshKey === `${t.artist.toLowerCase()}\n${t.name.toLowerCase()}` &&
                              "row-fresh",
                            isPending(t) && "den-pending",
                          )}
                          title={isPending(t) ? home("HM61") : undefined}
                        >
                          {/* touch-callout off + phone select-none: a long-press READS
                              the clipped title (HoldTitle) instead of raising the iOS
                              selection callout over the row (Rem, 2026-08-13). */}
                          <td className="py-2 pr-3 [-webkit-touch-callout:none]">
                            <div className="flex min-w-0 items-center gap-3">
                              {/* Phone: art fills the row's actual height (the three text
                                  lines) instead of floating small inside it — same row
                                  height, text shifted right (Rem). */}
                              <Art image={t.albumImage} sizeCls="size-12 sm:size-10" />
                              <div className="min-w-0 flex-1">
                                <HoldTitle text={t.name} />
                                {/* Phone line 2: artist left; playlist · time right-flush
                                    where the plays count used to sit (a day has no count:
                                    a repeat play is its own row; All time shows it). suppressHydrationWarning
                                    on the time: same clock/zone mechanisms as the cells
                                    below. It sits on the <p>, so it does not cover the
                                    time's <span>: a time that still differs (a stale
                                    cookie) throws the mismatch and React re-renders the
                                    rows on the client, as before (7806-5). */}
                                <div className="flex min-w-0 items-baseline gap-2">
                                  <p className="truncate text-[13px] sm:text-[0.8125rem] text-muted-foreground select-none sm:select-text">
                                    {t.artist}
                                  </p>
                                  <p
                                    suppressHydrationWarning
                                    className="ml-auto flex min-w-0 max-w-[55%] shrink-0 items-baseline text-[12px] tabular-nums text-muted-foreground/70 sm:hidden"
                                  >
                                    {/* The dot outside the clipped name: inside, a long name's cut took it
                                        too and the ellipsis ran into the time (lane 72746). */}
                                    {phoneFact ? (
                                      <>
                                        <span className="truncate">{phoneFact}</span>
                                        <span className="shrink-0">&nbsp;·&nbsp;</span>
                                      </>
                                    ) : null}
                                    <span className="whitespace-nowrap">
                                      {selected === "all" ? timeAgo(t.lastPlayed) : clockTime(t.lastPlayed, tz)}
                                    </span>
                                  </p>
                                </div>
                              </div>
                            </div>
                          </td>
                          <td className="hidden truncate py-2 pr-4 text-muted-foreground md:table-cell">
                            {t.album ?? "—"}
                          </td>
                          <td className="hidden py-2 pr-6 text-right tabular-nums text-muted-foreground sm:table-cell xl:pr-8">
                            {formatDuration(t.durationMs)}
                          </td>
                          {/* Explicit width on the phone: table-fixed takes its column
                              widths from the FIRST rendered row, and with the header row
                              display:none under sm that first row is this one — no width
                              hint meant a 50/50 split with the Song column, truncating
                              titles at half the screen. Desktop still sizes off the th. */}
                          <td className="hidden py-2 text-right tabular-nums text-muted-foreground sm:table-cell sm:w-14 sm:pr-6 xl:w-16 xl:pr-8">
                            {t.plays}
                          </td>
                          {/* suppressHydrationWarning: same two mechanisms as the phone fold
                              above — timeAgo()'s clock boundary, clockTime()'s server-UTC vs
                              browser-local zone (the server shifts by the `tzoffset` cookie, so
                              only a stale cookie or a DST change still differs). */}
                          <td
                            suppressHydrationWarning
                            className="hidden py-2 pr-6 text-right tabular-nums text-muted-foreground sm:table-cell xl:pr-8"
                          >
                            {selected === "all" ? timeAgo(t.lastPlayed) : clockTime(t.lastPlayed, tz)}
                          </td>
                          <td className="hidden py-2 text-right text-muted-foreground lg:table-cell">
                            <FromCell text={from ?? home("HM62")} />
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
                </div>
                {/* Fades the last rows while more sits below; gone at the end, so reaching
                    the bottom of the list is unmistakable. */}
                <div
                  className={cn(
                    "pointer-events-none absolute inset-x-0 bottom-0 h-16 bg-gradient-to-t from-background to-transparent transition-opacity duration-200",
                    dayMoreBelow ? "opacity-100" : "opacity-0",
                  )}
                />
              </div>
            )}
          </div>
        )}
      </section>

      {/* Bottom-centered search island. Sits below the content (the page reserves room), so
          it also reads as the bottom of the screen. Carries the songs/artists switch. */}
      <SearchIsland
        query={query}
        onQuery={setQuery}
        // Start pulling the index the moment the box is focused, so it is usually already in
        // hand by the first character. Idempotent — the first call is the only one that fetches.
        onFocus={loadIndex}
        onFocusChange={setSearchFocused}
        onKeyboardChange={setSearchKbUp}
        stayDocked={searchMode}
        placeholder={mode === "songs" ? home("HM64") : home("HM65")}
      >
        {/* Desktop sizes in the pill's unit (den.css --pill-u), so the switch keeps its fit in the
            pill as the pill grows. */}
        <div className="flex h-9 shrink-0 items-center gap-0.5 rounded-full bg-muted/60 p-0.5 sm:h-[calc(2*var(--pill-u))]">
          {(["songs", "artists"] as const).map((m) => (
            <button
              key={m}
              type="button"
              onClick={() => {
                setMode(m);
                setExpanded(null);
              }}
              aria-pressed={mode === m}
              className={cn(
                "relative tap44 h-8 rounded-full px-3.5 text-[13px] font-medium capitalize transition-colors sm:h-[calc(1.75*var(--pill-u))] sm:px-[calc(0.75*var(--pill-u))] sm:text-[length:calc(0.75*var(--pill-u))]",
                switchSide(mode === m),
              )}
            >
              {m === "songs" ? home("HM66") : home("HM67")}
            </button>
          ))}
        </div>
      </SearchIsland>
      {ctxMenu ? (
        <IdentityTrackMenu
          // Keyed on the identity: the component resolves ONCE per instance, so reusing
          // one instance across a second right-click showed song B's menu acting on song
          // A's resolved track (wave-2 audit, A11).
          key={`${ctxMenu.artist}\n${ctxMenu.name}`}
          name={ctxMenu.name}
          artist={ctxMenu.artist}
          playedFrom={ctxMenu.from}
          x={ctxMenu.x}
          y={ctxMenu.y}
          onClose={() => setCtxMenu(null)}
        />
      ) : null}
    </>
  );
}

// One clickable column header. Inactive: the same muted caps as any other header, brightening
// on hover. Active: full ink + the direction arrow — so the sort state is read off the column
// it applies to, not off a separate control.
function SortHead({
  k,
  label,
  sort,
  dir,
  onSort,
}: {
  k: Sort;
  label: string;
  sort: Sort;
  dir: "asc" | "desc";
  onSort: (k: Sort) => void;
}) {
  const on = sort === k;
  return (
    <button
      type="button"
      onClick={() => onSort(k)}
      aria-label={home("HM60", { column: label })}
      className={cn(
        "inline-flex items-center gap-1 uppercase transition-colors",
        on ? "text-foreground" : "hover:text-foreground",
      )}
    >
      {label}
      {on ? (
        dir === "asc" ? (
          <ArrowUp className="size-3" />
        ) : (
          <ArrowDown className="size-3" />
        )
      ) : null}
    </button>
  );
}

// A day row's "From" text, in a column that must not grow: the playlists a song lives in are
// routinely wider than it. At rest the cell clips to an ellipsis like every other column; while
// the cursor is on THIS cell the string scrolls past and back so the rest of it can be read.
//
// The overflow is measured here, on enter — one layout read, on the one cell being looked at —
// and handed to the animation as a distance and a duration (the keyframes live in den.css). It
// has to be measured: an animation that can't know how far the text hides either stops short or
// runs the text off the edge. Speed is constant, so a long list takes longer rather than moving
// faster, and a cell whose text fits does nothing at all.
const MARQUEE_PX_PER_S = 34;
/** The share of the keyframes that moves; the rest is the pause at each end. */
const MARQUEE_MOVING = 0.7;

function FromCell({ text }: { text: string }) {
  const box = useRef<HTMLSpanElement>(null);
  const start = () => {
    const el = box.current;
    if (!el) return;
    const over = el.scrollWidth - el.clientWidth;
    if (over <= 1) return;
    el.style.setProperty("--den-marquee-x", `${-over}px`);
    el.style.setProperty(
      "--den-marquee-dur",
      `${(over / MARQUEE_PX_PER_S / MARQUEE_MOVING).toFixed(2)}s`,
    );
    el.dataset.run = "";
  };
  const stop = () => {
    const el = box.current;
    if (el) delete el.dataset.run;
  };
  return (
    <span
      ref={box}
      onMouseEnter={start}
      onMouseLeave={stop}
      className="den-marquee inline-block max-w-full truncate align-middle text-left"
    >
      <span>{text}</span>
    </span>
  );
}

function Art({
  image,
  size = 11,
  sizeCls,
}: {
  image: string | null;
  size?: 9 | 10 | 11;
  /** Responsive size classes that replace the `size` mapping (e.g. "size-14 sm:size-10"). */
  sizeCls?: string;
}) {
  const cls = sizeCls ?? (size === 9 ? "size-9" : size === 10 ? "size-10" : "size-11");
  return image ? (
    <img src={image} alt="" loading="lazy" className={`${cls} shrink-0 rounded-[4px] object-contain`} />
  ) : (
    <span className={`${cls} shrink-0 rounded-[4px] bg-secondary`} />
  );
}

// A day row's title. Desktop: a plain selectable truncated line. Phone: press-and-hold
// walks the clipped remainder into view (same measured marquee as the From cell — the
// distance and speed come from the real overflow) and releases back; selection is off
// there so the hold reads the title instead of raising the text-selection callout.
function HoldTitle({ text }: { text: string }) {
  const box = useRef<HTMLParagraphElement>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  // This press scrolled the title: the click as it lifts is no tap on the row (lane 72776).
  const read = useRef(false);
  const start = () => {
    read.current = false;
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => {
      const el = box.current;
      if (!el) return;
      const over = el.scrollWidth - el.clientWidth;
      if (over <= 1) return;
      el.style.setProperty("--den-marquee-x", `${-over}px`);
      el.style.setProperty(
        "--den-marquee-dur",
        `${(over / MARQUEE_PX_PER_S / MARQUEE_MOVING).toFixed(2)}s`,
      );
      el.dataset.run = "";
      read.current = true;
    }, 350);
  };
  const stop = () => {
    if (timer.current) clearTimeout(timer.current);
    const el = box.current;
    if (el) delete el.dataset.run;
  };
  return (
    <p
      ref={box}
      onTouchStart={start}
      onTouchEnd={stop}
      onTouchCancel={stop}
      // A moving finger is a scroll, not a hold.
      onTouchMove={stop}
      onClick={(e) => {
        if (read.current) e.stopPropagation();
        read.current = false;
      }}
      className="den-marquee truncate select-none sm:select-text"
    >
      <span>{text}</span>
    </p>
  );
}

/** The right-hand slot of a result row: when the song was last played, or that it never was.
 *
 *  A never-played song is a normal result now that the box searches the library, so the row has
 *  to SAY that rather than leave the slot empty — an empty slot reads as a number still
 *  loading, which is the thing this whole change removed. It sits at half ink and in the same
 *  place a timestamp would, so a run of them settles into a column instead of shouting once per
 *  line, and ranking puts played songs first within each match tier, so they cluster.
 *
 *  `known: false` = the history payload didn't load, so there is no play data to report either
 *  way. That is NOT "never played" — it is the one thing this slot must never say on a guess. */
function PlayedAt({ last, known = true }: { last: number | null; known?: boolean }) {
  if (!known) {
    return (
      <p className="text-xs text-muted-foreground/40">{home("HM86")}</p>
    );
  }
  return last == null ? (
    <p className="text-xs text-muted-foreground/50">{home("HM75")}</p>
  ) : (
    // suppressHydrationWarning: timeAgo() reads the clock (see the song-table cells).
    <p suppressHydrationWarning className="text-xs tabular-nums text-muted-foreground">
      {timeAgo(iso(last))}
    </p>
  );
}

// A matched artist: their whole presence in this library on one row, expanding into the songs
// of theirs it holds — played ones first, with the count and when, then the rest (Rem,
// 2026-08-22: "I should be able to click their thing and then it should show me which ones I
// have played by them"). Same data as the song rows, already in memory.
function ArtistResult({
  group,
  index,
  expanded,
  onToggle,
  playsKnown,
}: {
  group: ArtistGroup;
  index: number;
  expanded: boolean;
  onToggle: () => void;
  playsKnown: boolean;
}) {
  const SHOW = 20;
  const [showAll, setShowAll] = useState(false);
  const listed = showAll ? group.entries : group.entries.slice(0, SHOW);
  const played = group.entries.filter((e) => e.plays.length > 0).length;
  return (
    <li className="den-row" style={{ "--i": index } as React.CSSProperties}>
      <button
        type="button"
        onClick={onToggle}
        aria-expanded={expanded}
        className="grid w-full grid-cols-[auto_minmax(0,1fr)_auto_auto] items-center gap-3 py-2 text-left [-webkit-touch-callout:none] sm:gap-4"
      >
        <Art image={group.image} />
        <div className="min-w-0">
          {/* Same 15px as the day table's titles — the results rows read as one system with
              the browsing view (Rem). */}
          <p className="truncate text-[15px] sm:text-[0.9375rem] font-medium select-none sm:select-text">{group.artist}</p>
          {/* Library first, listening second: how much of them you HAVE is the fact that
              survives an artist you've never got to. */}
          <p className="text-[13px] sm:text-[0.8125rem] text-muted-foreground">
            {songsText(group.songs)}
            {playsKnown && group.plays > 0 ? ` · ${playsText(group.plays)}` : ""}
            {playsKnown && played > 0 && played < group.songs ? ` · ${home("HM81", { n: played })}` : ""}
          </p>
        </div>
        <PlayedAt last={group.last} known={playsKnown} />
        <ChevronDown
          className={cn(
            "size-4 text-muted-foreground/60 transition-transform",
            expanded && "rotate-180",
          )}
        />
      </button>
      {expanded ? (
        <ul className="mb-2 ml-[3.75rem] space-y-1 border-l border-border/60 pl-4">
          {listed.map((e) => (
            <li
              key={e.key}
              className="grid grid-cols-[minmax(0,1fr)_auto_auto_auto] items-baseline gap-x-2 text-[13px] sm:gap-x-4 sm:text-[0.8125rem] md:grid-cols-[minmax(0,5fr)_minmax(0,4fr)_auto_auto]"
            >
              <span className="truncate">{e.name}</span>
              {/* The first playlist it is in, by name (a name can be a lone emoji): this is the
                  "which ones have I saved" half of the question. Its own column, so it never reads
                  as part of the title and a long title cannot push it out. */}
              <span className="max-w-[5rem] truncate text-right text-muted-foreground sm:max-w-[12rem] md:max-w-none md:text-left">
                {e.playlists[0]}
              </span>
              {/* Minimum widths line the counts and times up down the list. */}
              <span className="min-w-[2.25rem] text-right tabular-nums">
                {playsKnown && e.plays.length > 0 ? `×${e.plays.length}` : null}
              </span>
              <span className="min-w-[4rem] text-right tabular-nums text-muted-foreground">
                {playsKnown && e.plays.length > 0 ? timeAgo(iso(e.plays[0].minute)) : "—"}
              </span>
            </li>
          ))}
          {group.entries.length > SHOW && !showAll ? (
            <li>
              <button
                type="button"
                onClick={() => setShowAll(true)}
                className="text-[13px] sm:text-[0.8125rem] font-medium text-muted-foreground/80 transition-colors hover:text-foreground"
              >
                {home("HM82", { n: group.entries.length })}
              </button>
            </li>
          ) : null}
        </ul>
      ) : null}
    </li>
  );
}

// A matched song: one row no matter how many times it was played; the play count sits on the
// right and the row expands to where the song lives and the exact times it ran. Everything
// here is already in memory when the row mounts — art, album, counts, times, playlists — so
// the row is complete in its first frame and nothing reflows behind it.
function SongResult({
  entry,
  index,
  expanded,
  onToggle,
  onMenu,
  onHold,
  playsKnown = true,
}: {
  entry: Entry;
  /** Position in the result list — drives the staggered reveal's per-row delay. */
  index: number;
  expanded: boolean;
  onToggle: () => void;
  onMenu?: (e: React.MouseEvent) => void;
  /** The same menu from a touch hold at (x, y): iOS sends no contextmenu (lib/touch-hold.ts). */
  onHold: (x: number, y: number) => void;
  /** False when the history payload failed — the row then shows no play verdict at all. */
  playsKnown?: boolean;
}) {
  const { name, artist, album, image, playlists, plays } = entry;
  const SHOW = 12;
  const IN_SHOW = 4;
  const [showAllPlays, setShowAllPlays] = useState(false);
  const listed = showAllPlays ? plays : plays.slice(0, SHOW);
  // A never-played song still expands — to the playlists it sits in, which is the answer to
  // the question that put it on screen.
  const detail = plays.length > 0 || playlists.length > 0;
  return (
    <li className="den-row" style={{ "--i": index } as React.CSSProperties}>
      <button
        type="button"
        onClick={onToggle}
        onContextMenu={onMenu}
        onPointerDown={(e) => holdOpensMenu(e, onHold)}
        aria-expanded={expanded}
        className="grid w-full grid-cols-[auto_minmax(0,1fr)_auto_auto] items-center gap-3 py-2 text-left [-webkit-touch-callout:none] max-sm:select-none sm:gap-4 md:grid-cols-[auto_minmax(0,5fr)_minmax(0,4fr)_auto_auto]"
      >
        <Art image={image} />
        <div className="min-w-0">
          {/* 15px, matching the day table's titles — results were a step smaller than the
              browsing view and read as a different, cramped surface (Rem, 2026-08-13). */}
          <p className="truncate text-[15px] sm:text-[0.9375rem] font-medium select-none sm:select-text">{name}</p>
          <p className="truncate text-[13px] sm:text-[0.8125rem] text-muted-foreground select-none sm:select-text">{artist}</p>
        </div>
        <p className="hidden truncate text-[13px] sm:text-[0.8125rem] text-muted-foreground md:block">{album}</p>
        <div className="text-right">
          {playsKnown && plays.length > 1 ? (
            <p className="text-sm font-medium tabular-nums">×{plays.length}</p>
          ) : null}
          <PlayedAt last={plays[0]?.minute ?? null} known={playsKnown} />
        </div>
        <ChevronDown
          className={cn(
            "size-4 text-muted-foreground/60 transition-transform",
            expanded && "rotate-180",
            !detail && "opacity-0",
          )}
        />
      </button>
      {expanded && detail ? (
        <ul className="mb-2 ml-[3.75rem] space-y-1 border-l border-border/60 pl-4">
          {playlists.length > 0 ? (
            <li className="text-[13px] sm:text-[0.8125rem] text-muted-foreground/80">
              {playlists.length > IN_SHOW
                ? home("HM84", { playlists: playlists.slice(0, IN_SHOW).join(", "), n: playlists.length - IN_SHOW })
                : home("HM83", { playlists: playlists.join(", ") })}
            </li>
          ) : null}
          {listed.map((p, i) => (
            <li key={i} className="flex items-baseline gap-3 text-[13px] sm:text-[0.8125rem] text-muted-foreground">
              {/* Fixed width from sm up so the sources line up into a column rather than
                  ragging off each timestamp. */}
              <span className="shrink-0 tabular-nums sm:min-w-[8.5rem]">
                {exactTimeShort(iso(p.minute))}
              </span>
              {/* Where THAT play was listened from — the resolved playlist/album name, the bare
                  context type when the name never resolved, and nothing at all when the song is
                  no longer in the playlist it was credited to (db.ts's ctx_orphan). */}
              {p.source ? <span className="truncate">{p.source}</span> : null}
            </li>
          ))}
          {plays.length > SHOW && !showAllPlays ? (
            <li>
              <button
                type="button"
                onClick={() => setShowAllPlays(true)}
                className="text-[13px] sm:text-[0.8125rem] font-medium text-muted-foreground/80 transition-colors hover:text-foreground"
              >
                {home("HM82", { n: plays.length })}
              </button>
            </li>
          ) : null}
        </ul>
      ) : null}
    </li>
  );
}
