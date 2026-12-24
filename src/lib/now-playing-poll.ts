// When the now-playing leader polls /api/now-playing next, and who the leader is.
// Framework-free so the timing is known-answer tested with fake timers
// (tests/now-playing-poll.test.ts); now-playing-context.tsx wires it to React.
// docs/NOW_PLAYING_LATENCY.md has the chain, the budget and the measurements.
//
// The one thing that makes a track change show fast without a faster steady rate: a track's
// end is predictable (duration − progress), so the poll is timed to land just after it, and
// if Spotify still reports the old song there, a short burst re-asks until it moves. Manual
// skips are unpredictable and stay bounded by the steady cadence.

/** Playing, tab visible: the steady cadence (a manual skip shows within this + a round trip). 15 s
 *  from Phase 4a, the first friend (multi-user PLAN §7.6): the daily player volume of five users,
 *  not the 30-second window, is the reason; the end-of-track and focus polls keep their timing. */
export const STEADY_MS = 15_000;
/** Paused or idle: nothing changes on its own, so ask less often. A visibility return or any
 *  in-app player action polls at once regardless. 60 s (lane 71750, 71735 row 5): an idle visible
 *  tab was 240 /me/player calls an hour at 15 s, now 60; a play started on another device shows
 *  in an open idle tab up to 60 s later. */
export const PAUSED_MS = 60_000;
export const IDLE_MS = 60_000;
/** Playing, tab hidden: the slow check between track boundaries (Rem's call Q4 A, Dec 23, 2026;
 *  70120-2). A hidden leader whose end-of-song burst gave up used to schedule nothing and miss
 *  every later song. Under handoff.ts's HANDOFF_STALE_MS less a round trip, so a hidden Home
 *  tab's play handoff still credits a song it saw end. Hidden, paused or idle: still no poll. */
export const HIDDEN_STEADY_MS = 45_000;
/** How long after the predicted end the boundary poll fires. The anchor is when the previous
 *  reply ARRIVED, which is already later than when Spotify measured the progress. */
export const END_MARGIN_MS = 300;
/** Spotify still reporting the old song at the boundary (its state lags the device): re-ask
 *  this long after each reply, up to BURST_MAX times, then fall back to the steady cadence. */
export const BURST_GAP_MS = 700;
export const BURST_MAX = 6;
/** "Still at the end": the old song with at most this much left counts as Spotify not having
 *  caught up, not as a seek back. */
export const BOUNDARY_SLACK_MS = 1500;
/** A failed poll backs off from this, doubling (12, 24, 48, then 60 s): the 6 s cadence the steady
 *  rate had before Phase 4a, kept so errors retry on the same ladder. */
export const BACKOFF_BASE_MS = 6000;
export const MAX_BACKOFF_MS = 60_000;
/** A 429's Retry-After is honored up to this; a multi-hour quota ban still gets one cheap
 *  look every 5 min (the server's cooldown answers it without calling Spotify). */
export const MAX_RETRY_AFTER_MS = 5 * 60_000;
const MAX_SCHEDULE_MS = 20 * 60_000; // sanity cap — no real track runs this long

export type PolledPlaying = {
  track: { id: string };
  isPlaying: boolean;
  progressMs: number;
  durationMs: number;
} | null;

export type PollOutcome =
  /** `minPollMs`: the server's floor under every scheduled poll (the budget's economy and
   *  freeze, src/lib/budget/modes.ts); absent = keep the last one, 0 = none. */
  | { kind: "ok"; playing: PolledPlaying; minPollMs?: number }
  /** Non-200. `retryAfterMs` is set on a 429. */
  | { kind: "error"; retryAfterMs?: number }
  /** The poll was not sent (an optimistic action is suppressing polls), or its answer was held;
   *  try again after this. `confirm`: the re-ask of a held empty answer, the one check that runs
   *  under the server's floor (Rem's call Q4 A, 70120-3): at the floor it came past
   *  EMPTY_STALE_MS, so a stopped song stayed on the bar in economy and freeze. */
  | { kind: "skipped"; retryInMs: number; confirm?: boolean };

export type PollState = {
  failures: number;
  /** The track the pending poll was timed to catch the end of, or null. */
  boundaryOf: string | null;
  burstLeft: number;
  /** The last floor the server set (PollOutcome's minPollMs). */
  floorMs?: number;
};

export const INITIAL_POLL_STATE: PollState = { failures: 0, boundaryOf: null, burstLeft: 0 };

/** The delay before the next poll (null = none until something kicks the loop) and the new
 *  state, never under the server's floor: in economy and freeze that holds the track-end poll,
 *  the burst and the backoffs too, all but the one confirming re-ask of an empty answer (Rem's
 *  call Q4 A). A kick (the tab coming back, an in-app player action) is not scheduled, so it
 *  still polls at once. */
export function planNextPoll(
  state: PollState,
  outcome: PollOutcome,
  visible: boolean,
): { delay: number | null; state: PollState } {
  const floorMs = (outcome.kind === "ok" ? outcome.minPollMs : undefined) ?? state.floorMs ?? 0;
  const next = planCadence(state, outcome, visible);
  const floor = outcome.kind === "skipped" && outcome.confirm ? 0 : floorMs;
  return {
    delay: next.delay === null ? null : Math.max(next.delay, floor),
    state: floorMs ? { ...next.state, floorMs } : next.state,
  };
}

/** The cadence before the floor. Hidden tabs follow track boundaries, with a slow check
 *  (HIDDEN_STEADY_MS) between them while playing, which keeps a hidden Home tab's play handoff
 *  working (lane 72722: before it, ~1 call per track and none after a spent burst). */
function planCadence(
  state: PollState,
  outcome: PollOutcome,
  visible: boolean,
): { delay: number | null; state: PollState } {
  if (outcome.kind === "skipped") return { delay: Math.max(0, outcome.retryInMs), state };
  if (outcome.kind === "error") {
    const failures = state.failures + 1;
    const backoff = Math.min(BACKOFF_BASE_MS * 2 ** failures, MAX_BACKOFF_MS);
    const delay =
      outcome.retryAfterMs !== undefined
        ? Math.min(Math.max(outcome.retryAfterMs, backoff), MAX_RETRY_AFTER_MS)
        : backoff;
    return { delay, state: { ...state, failures } };
  }
  const p = outcome.playing;
  const calm = { failures: 0, boundaryOf: null, burstLeft: 0 };
  if (!p) return { delay: visible ? IDLE_MS : null, state: calm };
  if (!p.isPlaying) return { delay: visible ? PAUSED_MS : null, state: calm };
  const steady = visible ? STEADY_MS : HIDDEN_STEADY_MS;
  if (p.durationMs <= 0) return { delay: steady, state: calm };
  const remaining = Math.max(0, p.durationMs - p.progressMs);
  if (state.boundaryOf === p.track.id && remaining <= BOUNDARY_SLACK_MS) {
    if (state.burstLeft > 0) {
      return {
        delay: BURST_GAP_MS,
        state: { failures: 0, boundaryOf: p.track.id, burstLeft: state.burstLeft - 1 },
      };
    }
    // Burst spent: keep the boundary, so a song Spotify keeps pinned at its end is not
    // re-armed as a new boundary on the next answer (finding 70120-1).
    return { delay: steady, state: { failures: 0, boundaryOf: p.track.id, burstLeft: 0 } };
  }
  const toEnd = Math.min(remaining + END_MARGIN_MS, MAX_SCHEDULE_MS);
  if (toEnd <= steady) {
    return { delay: toEnd, state: { failures: 0, boundaryOf: p.track.id, burstLeft: BURST_MAX } };
  }
  return { delay: steady, state: calm };
}

// ── What reaches the bar (NOW_PLAYING_2S.md L2; its review, M3) ─────────────────────────────
/** A lone empty answer while a song is shown is held: asked again, and applied only when a
 *  second empty answer comes at least this long after the first. Home finishes the shown song
 *  on "nothing playing", and Spotify's player endpoints have answered empty mid-playback. */
export const EMPTY_CONFIRM_MS = 500;
/** A held empty answer older than this confirms nothing: the tab that held it stopped polling
 *  (leadership moved) before asking again, so the next empty answer is a new first one. */
export const EMPTY_STALE_MS = 5_000;
/** A return to the song that just ended, within this long of the change and within
 *  BOUNDARY_SLACK_MS of its end, is Spotify catching up (A → B → A at its end → B), ignored. A
 *  return near its start is a real "previous". */
export const FLIP_BACK_MS = 3_000;

export type ScreenMemory = {
  /** When the first of a run of empty answers came, or null. */
  emptySince: number | null;
  /** When the re-ask a replayed answer's hold asked for is due (lane 72729; lane 72731 moved it
   *  from the hold to the re-ask). EMPTY_STALE_MS runs from here, since a tab that held again kept
   *  polling, and that re-ask waits out the memo, up to NOW_PLAYING_MEMO_MS + 100. */
  dueAt?: number;
  /** The last change applied: the song it left and when. */
  lastChange: { fromId: string; at: number } | null;
};
export const NO_SCREEN_MEMORY: ScreenMemory = { emptySince: null, lastChange: null };

/** `memoLeftMs`: set when the answer is the server's memo (route.ts), the time the memo has
 *  left. A replay may be the very sample that started the run, so an empty one starts a run but
 *  never confirms it (lane 72729), and its re-ask waits for the memo to lapse. */
export function screenAnswer(
  shown: PolledPlaying,
  incoming: PolledPlaying,
  now: number,
  mem: ScreenMemory,
  memoLeftMs?: number,
): { action: "apply" | "ignore"; mem: ScreenMemory } | { action: "hold"; retryInMs: number; mem: ScreenMemory } {
  const { dueAt, ...rest } = mem;
  if (!incoming) {
    if (!shown) return { action: "apply", mem: { ...rest, emptySince: null } };
    const last = dueAt ?? mem.emptySince;
    const since = mem.emptySince !== null && last !== null && now - last <= EMPTY_STALE_MS ? mem.emptySince : now;
    if (memoLeftMs !== undefined) {
      const retryInMs = Math.max(EMPTY_CONFIRM_MS, memoLeftMs) + 100;
      return { action: "hold", retryInMs, mem: { ...rest, emptySince: since, dueAt: now + retryInMs } };
    }
    if (now - since >= EMPTY_CONFIRM_MS) return { action: "apply", mem: { ...rest, emptySince: null } };
    return { action: "hold", retryInMs: EMPTY_CONFIRM_MS - (now - since) + 100, mem: { ...rest, emptySince: since } };
  }
  const calm = { ...rest, emptySince: null };
  const back = mem.lastChange;
  if (
    shown &&
    back &&
    incoming.track.id === back.fromId &&
    shown.track.id !== incoming.track.id &&
    now - back.at < FLIP_BACK_MS &&
    incoming.durationMs > 0 &&
    incoming.durationMs - incoming.progressMs <= BOUNDARY_SLACK_MS
  ) {
    return { action: "ignore", mem: calm };
  }
  const changed = shown && shown.track.id !== incoming.track.id;
  return { action: "apply", mem: changed ? { ...calm, lastChange: { fromId: shown.track.id, at: now } } : calm };
}

/** An in-app play or pause sets what the next answers should show; Spotify's player state can
 *  lag the command past the 2 s window, and that stale answer used to be applied and kept for a
 *  full steady period (the bar snapped back to the old song, or to "playing", for up to 15 s; lane
 *  71787, finding 5). An answer that contradicts the action is asked again ACTION_RECHECK_MS
 *  later, up to ACTION_CONFIRM_TRIES times, then applied whatever it says. An answer received
 *  ACTION_CONFIRM_MS or more after the action is applied as it stands: Spotify's lag is seconds,
 *  so a contradiction that late (after a backoff, or at a steady poll) is a change made elsewhere. */
export const ACTION_CONFIRM_TRIES = 3;
export const ACTION_RECHECK_MS = 1000;
export const ACTION_CONFIRM_MS = 10_000;
export type ActionWant = { id: string; isPlaying: boolean };

/** Whether an answer contradicts an in-app action: another song after a play, or the other
 *  playing state after a play or a pause. An empty answer is screenAnswer's. */
export function contradictsAction(want: ActionWant, incoming: PolledPlaying): boolean {
  if (!incoming) return false;
  return incoming.track.id !== want.id || incoming.isPlaying !== want.isPlaying;
}

/** A state received `at` (a relayed broadcast, the localStorage cache) with a playing song's
 *  progress moved on to `now`, capped at the song. Home dates a song's start as receipt minus
 *  progress, so an unaged 30-second-old cache paint made the song look 30 s younger. */
export function agePlaying<P extends PolledPlaying>(p: P, at: number, now: number): P {
  if (!p || !p.isPlaying || now <= at) return p;
  const progressMs = p.progressMs + (now - at);
  return { ...p, progressMs: p.durationMs > 0 ? Math.min(p.durationMs, progressMs) : progressMs };
}

/** The longest a Save Queue walk holds the polls (it walks ≤ ~105 steps at ~0.3-0.8 s and gives up
 *  after 15 s stuck); past it the polls resume even if the action never answers. */
export const HOLD_MAX_MS = 3 * 60_000;

/** The provider's poll suppression: `until` = no poll applies before it; `hold` = the Save Queue
 *  hold it carries, if any (0 = none). */
export type Suppression = { until: number; hold: number };
export type SuppressionEvent =
  /** An in-app action's optimistic window (play, toggle). */
  | { kind: "action"; until: number }
  /** That action failed: show the real state at once. */
  | { kind: "failed" }
  /** A Save Queue hold, from this tab or another (0 = released). */
  | { kind: "hold"; until: number };

/** An action's window only ever lengthens the suppression and a failed action falls back to the
 *  hold, so a click during Save Queue's walk does not let a poll see the walk (review 0156 L-c).
 *  A hold sets both, shortening included: that is how its release reaches every tab. */
export function suppress(s: Suppression, e: SuppressionEvent): Suppression {
  if (e.kind === "action") return { ...s, until: Math.max(s.until, e.until) };
  if (e.kind === "failed") return { ...s, until: s.hold };
  return { until: e.until, hold: e.until };
}

/** Hold the polls for the length of `work` (Save Queue's walk: it skips through the queue and
 *  comes back to the song, and every song it passes would otherwise "end" on Home), then release
 *  them, whether the work succeeded or not. `hold(until)` sets the provider's suppression; 0
 *  releases it. */
export async function holdWhile<T>(
  work: () => Promise<T>,
  hold: (until: number) => void,
  now: () => number = Date.now,
): Promise<T> {
  hold(now() + HOLD_MAX_MS);
  try {
    return await work();
  } finally {
    hold(0);
  }
}

/** One timer, at most one request in flight. `kick()` polls now — or, if a request is already
 *  out, once more right after it lands (its answer may predate whatever prompted the kick). */
export class PollLoop {
  private state: PollState = INITIAL_POLL_STATE;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private inFlight = false;
  private again = false;
  private stopped = true;

  constructor(
    private readonly poll: () => Promise<PollOutcome>,
    private readonly visible: () => boolean,
    /** Told when a failed poll schedules the next one (its time): the provider relays it, so a
     *  follower neither rescues the lead nor polls before it (lane 71787, finding 11). */
    private readonly onBackoff?: (until: number) => void,
  ) {}

  /** `seed` = the last state this tab already holds (a new leader inheriting the old one's
   *  broadcast): the schedule continues from it instead of re-asking at once. `notBefore` = a
   *  backoff the old leader relayed: the first poll waits for it, seed or not. `floorMs` = the
   *  server's floor as the provider last heard it (its own answers or a relayed state); absent =
   *  keep this loop's own. A tab that never led has none of its own, and a seeded schedule under
   *  the floor polled at 15 s in freeze (lane 72731). */
  start(seed?: { playing: PolledPlaying; at: number }, notBefore = 0, floorMs?: number): void {
    if (!this.stopped) return;
    this.stopped = false;
    this.state = { ...INITIAL_POLL_STATE, floorMs: floorMs === undefined ? this.state.floorMs : floorMs || undefined };
    if (!seed && notBefore > Date.now()) {
      this.timer = setTimeout(() => {
        this.timer = null;
        void this.run();
      }, notBefore - Date.now());
      return;
    }
    if (!seed) {
      this.kick();
      return;
    }
    const next = planNextPoll(this.state, { kind: "ok", playing: seed.playing }, this.visible());
    this.state = next.state;
    const delay = next.delay === null ? null : Math.max(0, next.delay - (Date.now() - seed.at), notBefore - Date.now());
    if (delay === null) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      // The request from before a stop can still be out: poll once more when it lands.
      if (this.inFlight) {
        this.again = true;
        return;
      }
      void this.run();
    }, delay);
  }

  stop(): void {
    this.stopped = true;
    this.again = false;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  get running(): boolean {
    return !this.stopped;
  }

  /** Poll now unless a request is already out (its answer is fresh enough): the tab coming
   *  back into view, a newcomer asking for state. */
  wake(): void {
    if (!this.inFlight) this.kick();
  }

  kick(): void {
    if (this.stopped) return;
    if (this.inFlight) {
      this.again = true;
      return;
    }
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    void this.run();
  }

  private async run(): Promise<void> {
    this.inFlight = true;
    let outcome: PollOutcome;
    try {
      outcome = await this.poll();
    } catch {
      outcome = { kind: "error" };
    }
    this.inFlight = false;
    if (this.stopped) {
      // A reply to the request out at a stop still sets the server's floor, which the next
      // start keeps (finding 70885-1: dropping it let a seeded restart poll under the floor).
      if (outcome.kind === "ok" && outcome.minPollMs !== undefined) {
        this.state = { ...this.state, floorMs: outcome.minPollMs || undefined };
      }
      return;
    }
    const next = planNextPoll(this.state, outcome, this.visible());
    this.state = next.state;
    if (outcome.kind === "error" && next.delay !== null) this.onBackoff?.(Date.now() + next.delay);
    if (this.again) {
      this.again = false;
      // A deferred kick: like kick(), its poll replaces a pending timer (start(seed)'s, set
      // during a stop and seeded restart while this request was out).
      if (this.timer) clearTimeout(this.timer);
      this.timer = null;
      void this.run();
      return;
    }
    if (next.delay === null) return;
    // A stop and a seeded start while this request was out left start()'s timer pending.
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      if (this.inFlight) {
        this.again = true;
        return;
      }
      void this.run();
    }, next.delay);
  }
}

/** A leader shown again stands down within this long when the steal that took its lead was
 *  still on its way (its rejection lands after the tab came back): the provider claims again,
 *  or the hidden stealer would lead while this tab is visible (finding 70885-2). Any later
 *  stand-down while visible is a real steal (the two-window rescue) and is left alone. */
export const RECLAIM_MS = 1_000;

/** The subset of the Web Locks API the election uses (a fake in tests). */
export type LockManagerLike = {
  request(
    name: string,
    options: { signal?: AbortSignal; steal?: boolean },
    callback: () => Promise<void>,
  ): Promise<unknown>;
};

/** One leader per browser, and the leader is a VISIBLE tab whenever one exists, except across
 *  two windows: a tab already visible when the leading window is hidden gets no
 *  visibilitychange, so it follows the hidden leader (its track-boundary polls) until it goes 4
 *  poll periods (24 s; at the server's floor in economy and freeze) without a fresh state and the provider's staleness rescue, checked every
 *  2 (12 s), claims (now-playing-context.tsx; finding 70885-3). `claim()`
 *  steals the lock (call it when the tab becomes visible). The tab it was stolen from hears
 *  `onChange(false)` and queues again, so it takes over when the stealer closes. Before this a
 *  hidden leader kept the lock and a visible follower saw changes only through its ~24 s
 *  rescue poll. */
export function leaderElection(
  locks: LockManagerLike,
  name: string,
  /** A visible tab takes the lead at once; a hidden one queues. */
  visible: boolean,
  onChange: (leader: boolean) => void,
): { claim: () => void; dispose: () => void; isLeader: () => boolean } {
  let gen = 0;
  let disposed = false;
  let leader = false;
  let abortQueued: (() => void) | null = null;
  let releaseHeld: (() => void) | null = null;
  const set = (v: boolean) => {
    if (leader === v) return;
    leader = v;
    onChange(v);
  };
  const enter = (steal: boolean) => {
    if (disposed) return;
    const my = ++gen;
    abortQueued?.();
    abortQueued = null;
    let granted = false;
    const ac = steal ? null : new AbortController();
    if (ac) abortQueued = () => ac.abort();
    locks
      .request(name, ac ? { signal: ac.signal } : { steal: true }, () => {
        granted = true;
        if (disposed || my !== gen) return Promise.resolve();
        abortQueued = null;
        return new Promise<void>((res) => {
          releaseHeld = res;
          set(true);
        });
      })
      .catch(() => {
        // Not granted = we aborted it ourselves (a steal superseding it, or dispose). Granted
        // = it was stolen from us: stand down and wait in line again.
        if (!granted || my !== gen || disposed) return;
        releaseHeld = null;
        set(false);
        enter(false);
      });
  };
  enter(visible);
  return {
    claim: () => {
      if (!leader) enter(true);
    },
    dispose: () => {
      disposed = true;
      abortQueued?.();
      releaseHeld?.();
      releaseHeld = null;
      leader = false;
    },
    isLeader: () => leader,
  };
}

