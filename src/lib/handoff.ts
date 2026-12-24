// The instant-handoff verdict, extracted from den-home so the guards that killed three
// separate phantom-play bugs (Abracadabra 2026-08-16, the cache seed and the paused-state
// launder 2026-08-19) are a pure, known-answer-tested function. den-home supplies the
// observation state; this decides. Keep the constants in ONE place — the 0.40 bar is the
// same SKIP_FRACTION the store applies in recomputeSkipFlags (skip-rule.ts owns it).
//
// One verdict (docs/NOW_PLAYING_2S.md lane L2): Home judges how long the song was CURRENT,
// from the instant it became current to the instant it stopped, the quantity the store's
// isSkip reads off two played_at stamps: ran = min(end − start, duration), skip when
// ran < SKIP_FRACTION × duration. It used to judge the furthest position a poll saw, which a
// seek near the end inflated: 一路生花, 未必 and Faint were current for 12-23 s, Home saw
// 99-100% and listed them, and the store ruled all three skips. Pause time counts as
// listening on both sides. Within HANDOFF_PENDING_BAND_MS of the bar the two clocks cannot be
// told apart (the store's stamps carry ~0.5 s of noise), so the row shows as pending until the
// store lists the play.
//
// Home follows the store's rule where the two used to part (Rem, Dec 23, 2026, call 1 A; lane
// 70966's findings 2-4): when the next answer does not date the change (nothing playing, the next
// song paused at the first look, or seeked before it), the song stopped somewhere in a window up
// to a poll wide, and a bar inside that window rules pending; a song first seen after nothing was
// playing starts at the previous song's end, as the store's run does (skip-rule.ts: a play ran
// from the previous play's end); and repeat-one first seen paused is a new play.
import { SKIP_FRACTION } from "@/lib/skip-rule";

export type HandoffObservation = {
  /** When a poll last saw this song ACTUALLY PLAYING (never refreshed while paused). */
  seenAt: number;
  /** Whether this tab ever observed the song playing — a track first seen paused carries
   *  progress it earned before we were watching. */
  sawPlaying: boolean;
  /** When the song became current, on this tab's clock: the first playing observation's
   *  receipt minus its progress, never before the previous song's end. A song first seen paused
   *  right after the song before it starts at that song's end instead (pause time counts); after an
   *  empty answer or at mount, where this tab did not see it become current, at its first playing
   *  observation as above (finding 70966-1). */
  startAt: number;
  durationMs: number;
  /** Seen in a private session: Spotify lists none of those plays, so neither does Home. */
  privateSession?: boolean;
};

export type HandoffVerdict =
  | "stale"
  | "never-played"
  | "private"
  | "skip"
  | "no-today"
  | "pending"
  | "commit";

/** 90 s (lane 72722, Rem's call Q4 A; 60 s before): over the widest spacing of a tab's playing
 *  looks, freeze's 60 s floor (budget/modes.ts) and a hidden tab's HIDDEN_STEADY_MS, plus a round
 *  trip, so a song the tab watched end is credited in every mode (70144-1). A tab that slept for
 *  minutes still leaves the song to the sync. */
export const HANDOFF_STALE_MS = 90_000;
export const HANDOFF_SKIP_FRACTION = SKIP_FRACTION;
export const HANDOFF_UNKNOWN_DURATION_FLOOR_MS = 30_000;
export const HANDOFF_PENDING_BAND_MS = 1_500;

/** How long the song was current: end − start, capped at its duration (unknown = uncapped). */
export function handoffRun(p: Pick<HandoffObservation, "startAt" | "durationMs">, endAt: number): number {
  const ran = Math.max(0, endAt - p.startAt);
  return p.durationMs > 0 ? Math.min(ran, p.durationMs) : ran;
}

export function judgeHandoff(
  p: HandoffObservation,
  /** When the song stopped being current (the next song's start, or when nothing was playing). */
  endAt: number,
  now: number,
  /** Whether the play can go on a card for the browser's local today: the strip leads with it, or
   *  Home opens it (den-home's finish, lane 72755). If not, the play is the sync's alone. */
  dailyHeadIsToday: boolean,
): HandoffVerdict {
  // STALE = the tab slept holding this song and woke to a different one; a song that old
  // is the SYNC's business (it recorded the real play with its real time long ago).
  if (now - p.seenAt > HANDOFF_STALE_MS) return "stale";
  // Never observed playing in this tab = nothing to credit; its progress predates us.
  if (!p.sawPlaying) return "never-played";
  if (p.privateSession) return "private";
  const ran = handoffRun(p, endAt);
  const bar = p.durationMs > 0 ? p.durationMs * HANDOFF_SKIP_FRACTION : HANDOFF_UNKNOWN_DURATION_FLOOR_MS;
  // Strict `<`, as isSkip: exactly at the bar is a listen.
  const inBand = p.durationMs > 0 && Math.abs(ran - bar) <= HANDOFF_PENDING_BAND_MS;
  if (ran < bar && !inBand) return "skip";
  if (!dailyHeadIsToday) return "no-today";
  return inBand ? "pending" : "commit";
}

/** What Home keeps about the song on the bar between answers (den-home's lastPlayingRef). */
export type HandoffTrack = Omit<HandoffObservation, "startAt" | "privateSession"> & {
  id: string;
  title: string;
  artist: string;
  album: string | null;
  albumImage: string | null;
  source: string | null;
  /** The furthest position a playing observation saw (the beacon's `prog`). */
  maxProgress: number;
  /** When the last PLAYING observation predicted the song would end (receipt + duration −
   *  progress); the beacon's `end` is the finish minus this. Null when unknown. */
  endAt: number | null;
  /** When the song became current; null until it is seen playing. */
  startAt: number | null;
  /** When the song before it stopped being current (the fold's lastChangeAt): the instant the
   *  store's run starts from, after the song before it or after an empty stretch this tab watched
   *  (call 1 A); null at the mount, or after this tab went hidden with nothing playing. */
  changedAt: number | null;
  /** The window `changedAt` lies in when no answer dated it (the song before it ended into an
   *  empty answer, or this song was first seen paused or seeked): [earliest, latest]. Null or
   *  absent when dated. */
  changedSpan?: [number, number] | null;
  /** The window `startAt` lies in, likewise; judgeFinished judges the shortest and longest runs
   *  it allows (finding 70966-2, call 1 A). */
  startSpan?: [number, number] | null;
  privateSession: boolean;
  /** The receipt of the last answer that showed this song, paused included. */
  lastObservedAt: number;
  /** When that answer was sampled: its receipt for a live poll, earlier for a cached or relayed
   *  state or the one the provider holds when Home mounts. The song was still current then, so
   *  the next song cannot have started earlier (review 0156 H1). The receipt would date a cached
   *  state's song as current at the paint and move a skip's end forward (review 0158 finding 2). */
  lastSampledAt: number;
  /** That answer's progress, and whether it was playing (repeat-one reads where the song is). */
  lastProgressMs: number;
  lastWasPlaying: boolean;
};

/** One answer as the provider hands it to Home (now-playing-context's Playing). */
export type HandoffAnswer = {
  track: { id: string; title: string; artist: string; album?: string | null; albumImage: string | null };
  isPlaying: boolean;
  progressMs: number;
  durationMs: number;
  context: { name: string } | null;
  privateSession?: boolean;
} | null;

export type HandoffFold = {
  /** The song on the bar after this answer, or null. */
  current: HandoffTrack | null;
  /** The song this answer ended, and the instant it stopped being current. `earliest` and
   *  `latest` bound that instant when the answer does not date it (nothing playing, the next song
   *  paused at the first look, or seeked before it: up to a poll apart); otherwise both are
   *  `endedAt`. judgeFinished rules pending when the bar falls between them. */
  finished: { p: HandoffTrack; endedAt: number; earliest: number; latest: number } | null;
  /** When the last song this tab watched stopped being current. */
  lastChangeAt: number | null;
  /** The window that instant lies in when no answer dated it, else null (the finish's
   *  [earliest, latest]). den-home passes it back with lastChangeAt. */
  lastChangeSpan: [number, number] | null;
};

/** Fold one answer, received at `receivedAt` on this tab's clock, into Home's observation of
 *  the song on the bar. Pure: den-home keeps `current` and `lastChangeAt` between answers and
 *  judges `finished` (judgeFinished). Every instant is this tab's receipt minus Spotify's own
 *  progress (a duration); nothing subtracts a stamp from another machine's clock. `sampledAt` is
 *  when the provider took the state (never after its receipt); its progress is already aged to
 *  the receipt. `held`: the state the provider already held when Home mounted, whose progress is
 *  as of its sample, not of the mount, so the sample is its receipt (lane 7644, F4: mount −
 *  progress dated the start late by the state's age, and the same-song branch kept it).
 *  `lastChangeSpan`: the last fold's, kept with `lastChangeAt`. */
export function foldHandoff(
  prev: HandoffTrack | null,
  playing: HandoffAnswer,
  receivedAt: number,
  lastChangeAt: number | null,
  sampledAt: number = receivedAt,
  held = false,
  lastChangeSpan: [number, number] | null = null,
): HandoffFold {
  const span = (a: number, b: number): [number, number] | null => (a < b ? [a, b] : null);
  if (held) receivedAt = Math.min(sampledAt, receivedAt);
  const sampled = Math.min(sampledAt, receivedAt);
  // The previous song stopped being current at `changeAt` (the next song's start, or now):
  // never before it started, never in the future.
  const stop = (p: HandoffTrack, changeAt: number) => Math.min(receivedAt, Math.max(changeAt, p.startAt ?? changeAt));
  if (!playing?.track) {
    if (!prev) return { current: null, finished: null, lastChangeAt, lastChangeSpan };
    // It stopped after it was last seen current and by this answer's sample (finding 70966-2).
    const endedAt = stop(prev, sampled);
    const earliest = stop(prev, prev.lastSampledAt);
    return {
      current: null,
      finished: { p: prev, endedAt, earliest, latest: endedAt },
      lastChangeAt: endedAt,
      lastChangeSpan: span(earliest, endedAt),
    };
  }
  // Repeat-one: the same song, back under 3 s once it was due to end, is a new play (a
  // natural end, which Spotify lists). A jump back mid-song stays a seek. "Due to end" is the
  // last observed position, moved on only if it was playing: a pause past the old predicted
  // end followed by "previous" is a seek (review 0156 L-a).
  // A repeat first seen paused is a new play too (finding 70966-4, call 1 A): it used to fold into
  // the old play, so Home finished one play where the store lists two. Only when the song was last
  // seen playing, so it ran out: a pause near the end followed by "previous" ends no play Spotify is
  // known to list, and stays a seek, as before call 1 A (review of lane 72720, item 6).
  const restarted =
    !!prev &&
    prev.id === playing.track.id &&
    (playing.isPlaying || prev.lastWasPlaying) &&
    prev.durationMs > 0 &&
    prev.lastProgressMs + (prev.lastWasPlaying ? receivedAt - prev.lastObservedAt : 0) >= prev.durationMs - 2_000 &&
    playing.progressMs < 3_000;
  if (prev && prev.id === playing.track.id && !restarted) {
    const next = {
      ...prev,
      source: playing.context?.name ?? prev.source,
      lastObservedAt: receivedAt,
      lastSampledAt: sampled,
      lastProgressMs: playing.progressMs,
      lastWasPlaying: playing.isPlaying,
    };
    if (playing.privateSession) next.privateSession = true;
    // An in-app play is shown before Spotify answers, sometimes with no duration: the first
    // answer that knows it fills it in, or the run goes uncapped against the 30 s floor
    // (review 0156 M1).
    if (playing.durationMs > 0) next.durationMs = playing.durationMs;
    // Only a PLAYING observation refreshes the liveness stamp and earns progress — a paused
    // chip re-observed every 6s must not keep a dead song "fresh".
    if (playing.isPlaying) {
      next.maxProgress = Math.max(prev.maxProgress, playing.progressMs);
      next.seenAt = receivedAt;
      next.sawPlaying = true;
      next.endAt = playing.durationMs > 0 ? receivedAt + playing.durationMs - playing.progressMs : null;
      // A song first seen paused became current when the song before it stopped, and its paused
      // lead-in counts (finding 70966-1); after an empty answer, at that song's end, as the
      // store's run does (finding 70966-3, call 1 A). With no such instant (the mount), its first
      // playing look dates it.
      if (next.startAt === null) {
        next.startAt = prev.changedAt ?? Math.max(receivedAt - playing.progressMs, lastChangeAt ?? -Infinity);
        next.startSpan = prev.changedAt === null ? null : (prev.changedSpan ?? null);
      }
    }
    return { current: next, finished: null, lastChangeAt, lastChangeSpan };
  }
  let finished: HandoffFold["finished"] = null;
  if (prev) {
    // The new song's progress dates the change, but a seek before this first look moves that
    // date back, past the moment the previous song was last seen current (review 0156 H1: the
    // previous song's run went to the new one). Bounded by it, the error is one poll interval.
    const dated = receivedAt - playing.progressMs;
    const endedAt = stop(prev, Math.max(dated, prev.lastSampledAt));
    // Undated (finding 70966-2): a paused next song's progress has not aged, so the change lies
    // between the last look at this song and `dated`; a seek before the first look (playing or
    // paused) leaves it between that look and this receipt. A playing, unseeked next song dates it.
    const earliest = !playing.isPlaying ? stop(prev, prev.lastSampledAt) : endedAt;
    const latest = dated < prev.lastSampledAt ? stop(prev, receivedAt) : endedAt;
    finished = { p: prev, endedAt, earliest, latest };
    lastChangeAt = endedAt;
    lastChangeSpan = span(earliest, latest);
  }
  const current: HandoffTrack = {
    id: playing.track.id,
    title: playing.track.title,
    artist: playing.track.artist,
    album: playing.track.album ?? null,
    albumImage: playing.track.albumImage,
    durationMs: playing.durationMs,
    source: playing.context?.name ?? null,
    // A track first seen PAUSED starts with no credit: whatever progress it shows was earned
    // before this tab was watching.
    maxProgress: playing.isPlaying ? playing.progressMs : 0,
    seenAt: receivedAt,
    lastObservedAt: receivedAt,
    lastSampledAt: sampled,
    lastProgressMs: playing.progressMs,
    lastWasPlaying: playing.isPlaying,
    sawPlaying: !!playing.isPlaying,
    endAt: playing.isPlaying && playing.durationMs > 0 ? receivedAt + playing.durationMs - playing.progressMs : null,
    // Never before the previous song stopped: a seek before our first look would otherwise
    // date the start earlier. After an empty answer, at the previous song's end: the store's run
    // counts the silence between (finding 70966-3, call 1 A).
    startAt: playing.isPlaying
      ? prev || lastChangeAt === null
        ? Math.max(receivedAt - playing.progressMs, lastChangeAt ?? -Infinity)
        : lastChangeAt
      : null,
    changedAt: lastChangeAt,
    changedSpan: lastChangeAt === null ? null : lastChangeSpan,
    startSpan: playing.isPlaying && lastChangeAt !== null ? lastChangeSpan : null,
    privateSession: !!playing.privateSession,
  };
  return { current, finished, lastChangeAt, lastChangeSpan };
}

/** Home's verdict on a song the fold finished. A song never seen playing has no start; it is
 *  judged on its end alone (judgeHandoff rules it never-played first). When its start or its
 *  stop is only bounded (`startSpan`, `earliest` to `latest`) and the shortest and the longest
 *  run they allow rule differently, the bar lies inside the window: pending, as inside the band
 *  (finding 70966-2, call 1 A). */
export function judgeFinished(
  f: { p: HandoffTrack; endedAt: number; earliest?: number; latest?: number },
  now: number,
  dailyHeadIsToday: boolean,
): HandoffVerdict {
  const at = (start: number | null, end: number) =>
    judgeHandoff({ ...f.p, startAt: start ?? end }, end, now, dailyHeadIsToday);
  const v = at(f.p.startAt, f.endedAt);
  if (f.p.durationMs <= 0 || f.p.startAt === null) return v;
  const [s0, s1] = f.p.startSpan ?? [f.p.startAt, f.p.startAt];
  if (at(s1, f.earliest ?? f.endedAt) === at(s0, f.latest ?? f.endedAt)) return v;
  return dailyHeadIsToday ? "pending" : "no-today";
}

/** The handoff beacon's meta (client_metrics "handoff"). The machine fields lead (meta is cut
 *  at 180 characters): `id` and `at` (the instant it stopped, epoch ms on this tab's clock) let
 *  scripts/np-latency.mjs find the store's row for the play and compare verdicts; `pred` is the
 *  song before it here, so a play whose predecessor Spotify never listed is excluded (REVIEW M7).
 *  The track by its id, never its name, artist or playlist (multi-user PLAN §13.1): telemetry is
 *  what agents read while debugging, and from the first friend it is theirs too. A song played in
 *  a private session is filed with its run alone: the user asked Spotify not to record that
 *  listen (code review 0156 M2). /privacy's diagnostic-logs line says exactly this. */
export function handoffBeaconMeta(
  verdict: string,
  p: Pick<HandoffTrack, "id" | "seenAt" | "maxProgress" | "durationMs" | "privateSession">,
  i: { ran: number | null; endedAt: number; pred: string | null; now: number; vsEndMs: number | undefined },
): string {
  const run = i.ran === null ? "?" : `${(i.ran / 1000).toFixed(1)}s`;
  if (p.privateSession) return `private|run=${run}`;
  const prog = p.durationMs > 0 ? `${Math.round((p.maxProgress / p.durationMs) * 100)}%` : "?";
  const end = i.vsEndMs === undefined ? "?" : `${(i.vsEndMs / 1000).toFixed(1)}s`;
  return `${verdict}|id=${p.id}|run=${run}|at=${i.endedAt}|pred=${i.pred ?? ""}|gap=${Math.round((i.now - p.seenAt) / 1000)}s|prog=${prog}|end=${end}`;
}

/** What the next song's beacon names as its `pred`: a private-session song by no id, which
 *  np-latency still reads as "not the store's predecessor" and excludes. */
export function handoffPredToken(p: Pick<HandoffTrack, "id" | "privateSession">): string {
  return p.privateSession ? "private" : p.id;
}
