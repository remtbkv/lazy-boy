// Phase 3's probe and harvest policy (docs/multi-user/PLAN.md §7.2-7.4), pure, in place of the
// single-user harvest gate. Known answers in tests/harvest-policy.test.ts.
//
// The probe is `/me/player` alone: it reports the active device's track, and 204 only when no
// device is active (GOTCHAS "Player simulation"). What it last saw lives in the user's own
// `meta` (`probe`), written only when the track or the play state changes, so a probe that
// changes nothing writes nothing (scale 8). A **track change** is a different track id, the same
// track with progress lower than the time since the last write allows (a repeat), or playback
// stopped (the session tail).
//
// A harvest is one recently-played call (the last 50 plays). Each is tagged with the trigger
// that fired, which `api_log.source` records as `harvest:<trigger>` for Phase 3's soak.
import type { BrakeMode } from "@/lib/brake";

/** What `/me/player` answered: null for a 204 (no active device). */
export type PlayerObservation = { trackId: string | null; isPlaying: boolean; progressMs: number } | null;

/** The user's `meta.probe`. Times are epoch ms. */
export type ProbeState = {
  v: 1;
  /** The last track seen; kept when the device goes away, so a resume is not a change. */
  track: string | null;
  /** Its progress at `at`. */
  progressMs: number;
  /** When this state was written: the anchor a repeat is measured from. */
  at: number;
  /** When playback was seen stopped (paused or no device); null while playing. */
  stoppedAt: number | null;
  /** Track changes since the last harvest that landed. */
  changes: number;
  /** A session tail waiting for its harvest. */
  tail: boolean;
  /** The tail's one retry, due at this time. */
  retryAt: number | null;
};

export type HarvestTrigger = "change" | "tail" | "tail-retry" | "completeness" | "backstop" | "open-app";

// A report or clock lag of a few seconds is not a repeat.
const REPEAT_SLACK_MS = 10_000;

export function observe(
  prev: ProbeState | null,
  obs: PlayerObservation,
  now: number,
): { next: ProbeState; write: boolean; change: boolean } {
  const playingNow = obs !== null && obs.isPlaying;
  const trackNow = obs?.trackId ?? null;
  const progressNow = obs?.progressMs ?? 0;
  if (!prev) {
    return {
      next: {
        v: 1,
        track: trackNow,
        progressMs: progressNow,
        at: now,
        stoppedAt: playingNow ? null : now,
        changes: 0,
        tail: false,
        retryAt: null,
      },
      write: true,
      change: false,
    };
  }
  const wasPlaying = prev.stoppedAt === null;
  const newTrack = trackNow !== null && trackNow !== prev.track;
  // Where the same track would be had it simply played on since the last write.
  const expected = prev.progressMs + (wasPlaying ? now - prev.at : 0);
  const repeat = !newTrack && playingNow && trackNow === prev.track && progressNow < expected - REPEAT_SLACK_MS;
  const stopped = wasPlaying && !playingNow;
  const change = newTrack || repeat || stopped;
  if (!change && playingNow === wasPlaying) return { next: prev, write: false, change: false };
  return {
    next: {
      v: 1,
      track: trackNow ?? prev.track,
      progressMs: obs ? progressNow : prev.progressMs,
      at: now,
      stoppedAt: playingNow ? null : wasPlaying ? now : prev.stoppedAt,
      changes: prev.changes + (change ? 1 : 0),
      tail: prev.tail || stopped,
      retryAt: prev.retryAt,
    },
    write: true,
    change,
  };
}

/** Half of the 50-play window (B §7.4): fires whatever the brake says. */
export const COMPLETENESS_CHANGES = 25;
/** The session tail's one retry (§7.4, late listings: p95 end-to-stored 300 s). */
export const TAIL_RETRY_MS = 5 * 60_000;
/** Every due time counts 30 s early, so a late tick does not stretch two minutes to four. */
export const EARLY_MS = 30_000;
/** No harvest within a minute of the last, whatever fired: an open tab's load (B's H4) and the
 *  cron's step never harvest one user twice in a minute (§7.6). What fired stays pending. */
const MIN_GAP_MS = 60_000;
/** A player-endpoint refusal (§7.8): users active in the last 3 hours, every 30 minutes. */
const BLIND_ACTIVE_MS = 3 * 3_600_000;
const BLIND_EVERY_MS = 30 * 60_000;
const BATCH_MS: Record<BrakeMode, number> = { normal: 0, share: 15 * 60_000, all: 30 * 60_000 };
/** A track change waits this long after the last harvest unless the user's tab was seen in the
 *  last `WATCHED_MS` (lane 71805, audit 71804 F1): three quarters of Rem's scarce calls were
 *  per-track harvests made while no tab was open. The cap that keeps every play: a harvest returns
 *  the last 50 plays, and 20 minutes plus one late probe (2 minutes) of the shortest listed plays
 *  (30 s, audit 71804) is 44. A stop still fires its tail at once, and opening the app catches up. */
export const UNWATCHED_BATCH_MS = 20 * 60_000;
/** The tab pings /api/sync every 2 minutes while visible; 5 minutes allows one missed ping. */
export const WATCHED_MS = 5 * 60_000;

export type HarvestInput = {
  now: number;
  /** The probe state after this tick's observation, or the stored one when the probe failed. */
  probe: ProbeState | null;
  /** False when `/me/player` could not be asked (refused, cooling down, failed). */
  probeOk: boolean;
  lastHarvestAt: number | null;
  brake: BrakeMode;
  /** Hourly until the first friend, 2 hours from Phase 4a (§7.4). */
  backstopMs: number;
  /** The recently-played bucket's cooldown (`app_meta` `cooldown:recently-played`). */
  cooldownUntil: number;
  /** A load or a return to the tab (/api/sync, §7.6). */
  openApp: boolean;
  /** When the user's tab last pinged /api/sync (`sync_state.tab_at`); null or absent when never. */
  tabAt?: number | null;
  /** A friend with no sign-in for 30 days (`dormant`): the backstop alone fires. */
  dormant?: boolean;
};

/** No sign-in for this long and a friend drops to the 2-hour backstop alone: no probe, no library
 *  rescan, next step 2 hours on (lane 71769, 71740 For Rem 4, pending Rem). The admin never does,
 *  nor a user with no stamp, nor a step an open tab runs. */
export const DORMANT_AFTER_MS = 30 * 86_400_000;

export function dormant(u: { isAdmin: boolean; lastSignIn: number | null }, now: number): boolean {
  return !u.isAdmin && u.lastSignIn !== null && now - u.lastSignIn >= DORMANT_AFTER_MS;
}

/** Which trigger fires, or null. Ordered so a harvest the cron would make anyway is tagged as
 *  the cron's, and `open-app` marks only the catch-ups opening the app added. */
export function decideHarvest(i: HarvestInput): HarvestTrigger | null {
  if (i.now < i.cooldownUntil) return null;
  const since = i.lastHarvestAt === null ? Infinity : i.now - i.lastHarvestAt;
  if (since < MIN_GAP_MS) return null;
  if (i.dormant) return since >= i.backstopMs ? "backstop" : null;
  const p = i.probe;
  // Past the app's budget (`all`) the tail, its retry and opening the app wait for the 30-minute
  // batch too, or they alone carry a heavy day past the ban line (lane 71750, 71735 row 1).
  // Held here rather than filtered after, so a held tail does not stand in front of the backstop.
  // Completeness and the backstop still fire.
  const held = i.brake === "all" && since < BATCH_MS.all;
  if (p?.tail && !held) return "tail";
  if (p && p.changes >= COMPLETENESS_CHANGES) return "completeness";
  const watched = i.tabAt != null && i.now - i.tabAt <= WATCHED_MS;
  if (p && p.changes > 0 && since >= Math.max(BATCH_MS[i.brake], watched ? 0 : UNWATCHED_BATCH_MS)) return "change";
  if (p?.retryAt != null && i.now >= p.retryAt - EARLY_MS && !held) return "tail-retry";
  if (since >= i.backstopMs) return "backstop";
  if (!i.probeOk && p && (p.stoppedAt === null || i.now - p.stoppedAt <= BLIND_ACTIVE_MS) && since >= BLIND_EVERY_MS) {
    return "backstop";
  }
  if (i.openApp && p && p.changes > 0 && !held) return "open-app";
  return null;
}

/** The probe state once a harvest has landed: every change it covered is cleared, and a tail
 *  harvest books its one retry. Any other harvest covers a pending retry. */
export function afterHarvest(p: ProbeState, trigger: HarvestTrigger, now: number): ProbeState {
  return { ...p, changes: 0, tail: false, retryAt: trigger === "tail" ? now + TAIL_RETRY_MS : null };
}

// ── cadence (§7.2; decision 28 as ruled: every user every 2 minutes, whatever N) ─────────────

export const PROBE_EVERY_MS = 2 * 60_000;
export const BACKOFF_MAX_MS = 60 * 60_000;

/** FNV-1a over the uid: where in the 2-minute cycle this user's probes fall, so users spread
 *  across the even and odd minutes' ticks. */
export function uidPhase(uid: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < uid.length; i++) {
    h ^= uid.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h % PROBE_EVERY_MS;
}

/** An idle user's cadence (`syncStateFor` idle: nothing played in the last 30 minutes): every 5
 *  minutes, PLAN §7.2's original idle cadence (lane 71750, 71735 row 6). The first song after a
 *  break is seen up to 5 minutes in; its play is listed only once it ends, so its row lands about
 *  when it does at 2 minutes. */
export const IDLE_PROBE_EVERY_MS = 5 * 60_000;

/** The next due time after a step claimed at `tickAt`. `everyMs` (2 minutes, or 5 when idle) after
 *  the due time it served, so a tick a minute (both pingers) or every two minutes (either alone)
 *  probes an active user every two minutes. A user who fell behind (first step, an outage, a
 *  backoff) rejoins at their own phase, more than 90 s out (more than `everyMs` less 30 s when
 *  idle), so the next minute's tick does not take them again. */
export function nextDue(uid: string, prevDue: number, tickAt: number, everyMs: number = PROBE_EVERY_MS): number {
  const next = prevDue + everyMs;
  if (next > tickAt + EARLY_MS) return next;
  const from = tickAt + (everyMs - PROBE_EVERY_MS) + 3 * EARLY_MS;
  const phase = uidPhase(uid);
  const k = Math.floor((from - phase) / PROBE_EVERY_MS) + 1;
  return k * PROBE_EVERY_MS + phase;
}

/** `backoff` after the n-th failure in a row: 2, 4, 8 … 60 minutes. */
export function backoffMs(failures: number): number {
  return Math.min(PROBE_EVERY_MS * 2 ** Math.max(0, failures - 1), BACKOFF_MAX_MS);
}

const ACTIVE_WINDOW_MS = 30 * 60_000;

/** `sync_state.state` for a step that succeeded: `active` within 30 minutes of a play. */
export function syncStateFor(p: ProbeState | null, now: number): "active" | "idle" {
  if (p && (p.stoppedAt === null || now - p.stoppedAt <= ACTIVE_WINDOW_MS)) return "active";
  return "idle";
}
