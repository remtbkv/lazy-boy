// Lane 70885, layer B harness: N tabs, each a real PollLoop + real leaderElection wired the way
// src/components/now-playing-context.tsx:422-565 wires them (visibility → wake or claim, the 12 s
// rescue that claims after 24 s without a fresh state, onChange → start(seed if under 6 s old) or
// stop, plus lane 70962's re-claim on a visible stand-down within RECLAIM_MS of being shown as
// leader, close → stop + dispose), over a scripted clock (no real timers, no network) and a Web
// Locks fake whose grants and steal rejections arrive after a lock-manager latency, in order per
// request (grant callback before that request's rejection).
import {
  BURST_GAP_MS,
  END_MARGIN_MS,
  IDLE_MS,
  MAX_BACKOFF_MS,
  MAX_RETRY_AFTER_MS,
  PAUSED_MS,
  PollLoop,
  RECLAIM_MS,
  STEADY_MS,
  leaderElection,
  type LockManagerLike,
  type PolledPlaying,
  type PollOutcome,
} from "@/lib/now-playing-poll";
import { NOW_PLAYING_MIN_POLL_MS } from "@/lib/budget/modes";

const MAX_SCHEDULE_MS = 20 * 60_000; // now-playing-poll.ts:31
const POLL_MS = STEADY_MS; // now-playing-context.tsx:114

export function mulberry32(a: number) {
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ── scripted clock ───────────────────────────────────────────────────────────────────────────
type Timer = { id: number; due: number; fn: () => void; every?: number; tag: "loop" | "harness" | "lock"; ms: number; setAt: number };
const realSetImmediate = globalThis.setImmediate;
const flush = () => new Promise<void>((r) => realSetImmediate(r));

export class Clock {
  now = 0;
  private seq = 0;
  timers = new Map<number, Timer>();
  add(fn: () => void, ms: number, tag: Timer["tag"], every?: number): number {
    const id = ++this.seq;
    const d = Number.isFinite(ms) ? Math.max(0, ms) : 0;
    this.timers.set(id, { id, due: this.now + d, fn, every, tag, ms, setAt: this.now });
    return id;
  }
  clear(id: unknown) {
    if (typeof id === "number") this.timers.delete(id);
  }
  pendingLockOps() {
    for (const t of this.timers.values()) if (t.tag === "lock") return true;
    return false;
  }
  private next(limit: number): Timer | null {
    let best: Timer | null = null;
    for (const t of this.timers.values()) if (t.due <= limit && (!best || t.due < best.due || (t.due === best.due && t.id < best.id))) best = t;
    return best;
  }
  /** Fire every timer due up to `until`, one at a time, settling microtasks after each. */
  async runUntil(until: number, after: () => void) {
    for (;;) {
      const t = this.next(until);
      if (!t) break;
      this.now = t.due;
      if (t.every !== undefined) t.due += t.every;
      else this.timers.delete(t.id);
      t.fn();
      await flush();
      after();
    }
    this.now = Math.max(this.now, until);
  }
}

// ── Web Locks fake ───────────────────────────────────────────────────────────────────────────
type Entry = { cb: () => Promise<void>; resolve: () => void; reject: (e: unknown) => void; owner: number; cbAt: number; dead: boolean };
export class AsyncLocks implements LockManagerLike {
  holder: Entry | null = null;
  queue: Entry[] = [];
  constructor(private clock: Clock, private latency: () => number, public owner: { current: number }) {}
  request(_name: string, opts: { signal?: AbortSignal; steal?: boolean }, cb: () => Promise<void>): Promise<unknown> {
    return new Promise<void>((resolve, reject) => {
      const e: Entry = { cb, resolve, reject, owner: this.owner.current, cbAt: -1, dead: false };
      if (opts.steal) {
        const h = this.holder;
        this.holder = null;
        if (h) this.rejectLater(h, "stolen");
        this.grant(e);
        return;
      }
      if (opts.signal?.aborted) {
        reject(new DOMException("aborted", "AbortError"));
        return;
      }
      if (!this.holder && this.queue.length === 0) {
        this.grant(e);
        return;
      }
      this.queue.push(e);
      opts.signal?.addEventListener("abort", () => {
        const i = this.queue.indexOf(e);
        if (i >= 0) {
          this.queue.splice(i, 1);
          reject(new DOMException("aborted", "AbortError"));
        }
      });
    });
  }
  private rejectLater(h: Entry, why: string) {
    h.dead = true;
    // Same-requester order: a grant's callback is delivered before that request's rejection.
    const at = Math.max(this.clock.now + this.latency(), h.cbAt);
    this.clock.add(() => h.reject(new DOMException(why, "AbortError")), at - this.clock.now, "lock");
  }
  private grant(e: Entry) {
    this.holder = e;
    const lat = this.latency();
    e.cbAt = this.clock.now + lat;
    this.clock.add(() => {
      void e.cb().then(() => {
        if (this.holder !== e) return; // stolen meanwhile: already rejected
        this.holder = null;
        e.resolve();
        const n = this.queue.shift();
        if (n) this.grant(n);
      });
    }, lat, "lock");
  }
}

// ── the world: what Spotify answers ──────────────────────────────────────────────────────────
type Seg = { t0: number; kind: "idle" | "paused" | "playing"; id: string; dur: number; p0: number; lag: number };
export type World = {
  stateAt: (t: number) => PolledPlaying;
  outcome: (t: number) => { o: PollOutcome; throws: boolean; rtt: number };
  floorAt: (t: number) => number;
};

export function makeWorld(r: () => number, horizon: number): World {
  const segs: Seg[] = [];
  let t = 0;
  let n = 0;
  while (t < horizon + 60_000) {
    const u = r();
    const dur = r() < 0.15 ? 2_000 + Math.floor(r() * 8_000) : 30_000 + Math.floor(r() * 240_000);
    const lag = r() < 0.4 ? Math.floor(r() * 9_000) : 0; // Spotify still reports the old song at its end
    if (u < 0.1) {
      const len = 5_000 + Math.floor(r() * 90_000);
      segs.push({ t0: t, kind: "idle", id: "", dur: 0, p0: 0, lag: 0 });
      t += len;
    } else if (u < 0.25) {
      const len = 5_000 + Math.floor(r() * 90_000);
      segs.push({ t0: t, kind: "paused", id: `s${n++}`, dur, p0: Math.floor(r() * dur), lag: 0 });
      t += len;
    } else {
      const p0 = r() < 0.5 ? 0 : Math.floor(r() * dur);
      const len = r() < 0.2 ? Math.floor(r() * (dur - p0)) : dur - p0 + lag; // a manual skip or the natural end
      segs.push({ t0: t, kind: "playing", id: `s${n++}`, dur, p0, lag });
      t += Math.max(1, len);
    }
  }
  const modes: { t0: number; f: number }[] = [{ t0: 0, f: 0 }];
  for (let m = 0; m < 4; m++) {
    if (r() < 0.5) modes.push({ t0: Math.floor(r() * horizon), f: Object.values(NOW_PLAYING_MIN_POLL_MS)[Math.floor(r() * 3)] });
  }
  modes.sort((a, b) => a.t0 - b.t0);
  const floorAt = (x: number) => {
    let f = 0;
    for (const m of modes) if (m.t0 <= x) f = m.f;
    return f;
  };
  const stateAt = (x: number): PolledPlaying => {
    let s = segs[0];
    for (const g of segs) if (g.t0 <= x) s = g;
    if (s.kind === "idle") return null;
    if (s.kind === "paused") return { track: { id: s.id }, isPlaying: false, progressMs: s.p0, durationMs: s.dur };
    const progressMs = Math.min(s.dur, s.p0 + (x - s.t0));
    return { track: { id: s.id }, isPlaying: true, progressMs, durationMs: s.dur };
  };
  const outcome = (x: number) => {
    const u = r();
    const rtt = 50 + Math.floor(r() * (r() < 0.1 ? 4_000 : 600));
    if (u < 0.02) return { o: { kind: "error" } as PollOutcome, throws: true, rtt };
    if (u < 0.09) return { o: { kind: "error" } as PollOutcome, throws: false, rtt };
    if (u < 0.12) {
      const ra = [1_000, 30_000, 120_000, 7_200_000][Math.floor(r() * 4)];
      return { o: { kind: "error", retryAfterMs: ra } as PollOutcome, throws: false, rtt };
    }
    if (u < 0.16) return { o: { kind: "skipped", retryInMs: 100 + Math.floor(r() * 5_000) } as PollOutcome, throws: false, rtt: 0 };
    const playing = stateAt(x + 100);
    const o: PollOutcome = r() < 0.15 ? { kind: "ok", playing } : { kind: "ok", playing, minPollMs: floorAt(x) };
    return { o, throws: false, rtt };
  };
  return { stateAt, outcome, floorAt };
}

// ── events ───────────────────────────────────────────────────────────────────────────────────
export type Ev =
  | { at: number; kind: "open"; visible: boolean }
  | { at: number; kind: "close"; which: number }
  | { at: number; kind: "show"; which: number } // single window: the shown tab replaces the visible one
  | { at: number; kind: "hideAll" }
  | { at: number; kind: "showWin" } // the window comes back with its last visible tab
  | { at: number; kind: "flip"; which: number } // multi-window: one tab's own visibility toggles
  | { at: number; kind: "action" }; // an in-app player action in the visible tab → refresh()

export type CaseSpec = { worldSeed: number; multi: boolean; horizon: number; events: Ev[]; lockMax: number };

export function genCase(seed: number, index: number): CaseSpec {
  const r = mulberry32(seed * 7_919 + index * 104_729 + 1);
  const multi = r() < 0.3;
  const horizon = 120_000 + Math.floor(r() * 480_000);
  const events: Ev[] = [{ at: 0, kind: "open", visible: true }];
  let t = 0;
  const n = 5 + Math.floor(r() * 30);
  for (let i = 0; i < n; i++) {
    const g = r();
    t += g < 0.2 ? Math.floor(r() * 30) : g < 0.4 ? Math.floor(r() * 1_000) : Math.floor(r() * 40_000);
    if (t > horizon) break;
    const u = r();
    const which = Math.floor(r() * 8);
    if (u < 0.2) events.push({ at: t, kind: "open", visible: r() < 0.6 });
    else if (u < 0.32) events.push({ at: t, kind: "close", which });
    else if (u < 0.6) events.push(multi ? { at: t, kind: "flip", which } : { at: t, kind: "show", which });
    else if (u < 0.7) events.push({ at: t, kind: "hideAll" });
    else if (u < 0.8) events.push({ at: t, kind: "showWin" });
    else events.push({ at: t, kind: "action" });
  }
  const lockMax = [0, 2, 20][Math.floor(r() * 3)];
  // SIM_LOCKMAX (diagnostic): every case with this lock latency bound instead
  const env = process.env.SIM_LOCKMAX;
  return { worldSeed: Math.floor(r() * 2 ** 31), multi, horizon, events, lockMax: env === undefined ? lockMax : Number(env) };
}

// ── the run ──────────────────────────────────────────────────────────────────────────────────
export type Violation = { prop: string; t: number; detail: string };

type Landing = { t: number; o: PollOutcome; visible: boolean };
type Tab = {
  n: number;
  open: boolean;
  visible: boolean;
  isLeader: boolean;
  loop: PollLoop;
  election: ReturnType<typeof leaderElection>;
  rescue: number;
  inFlight: number;
  floor: number; // oracle: the last minPollMs this tab's own replies carried
  landing: Landing | null;
  attributed: Set<number>;
  expectSendAt: number | null; // a kick: a send is due at this instant
  expectAgain: boolean; // a kick while in flight: a send is due when the request lands
  sends: number;
  stops: number;
  staleFollowerSince: number | null;
  shownAsLeaderAt: number; // context's onVisible leader branch (finding 70885-2's re-claim)
};

export async function runCase(spec: CaseSpec): Promise<{ violations: Violation[]; stats: Record<string, number> }> {
  const clock = new Clock();
  const wr = mulberry32(spec.worldSeed);
  const world = makeWorld(wr, spec.horizon);
  const owner = { current: 0 };
  const locks = new AsyncLocks(clock, () => Math.floor(wr() * (spec.lockMax + 1)), owner);
  const violations: Violation[] = [];
  const seen = new Set<string>();
  const fail = (prop: string, detail: string) => {
    if (seen.has(prop)) return;
    seen.add(prop);
    violations.push({ prop, t: clock.now, detail });
  };
  const stats: Record<string, number> = { sends: 0, hiddenLeaderWithVisibleMs: 0, globalUnderFloor: 0, leaderlessOpenMs: 0 };
  const tabs: Tab[] = [];
  let shared: { playing: PolledPlaying; at: number } | null = null;
  let lastVisible: Tab | null = null; // single window: the tab the window shows
  let windowShown = true;
  let lastGlobalSend = -Infinity;

  const real = { setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout, now: Date.now };
  // Only the module under test rides the scripted clock; anything else (vitest's own rpc) keeps real timers.
  (globalThis as { setTimeout: unknown }).setTimeout = (fn: () => void, ms?: number, ...rest: unknown[]) =>
    (new Error().stack ?? "").includes("now-playing-poll") ? clock.add(fn, ms ?? 0, "loop") : real.setTimeout(fn, ms, ...rest);
  (globalThis as { clearTimeout: unknown }).clearTimeout = (id: unknown) =>
    typeof id === "number" ? clock.clear(id) : real.clearTimeout(id as Parameters<typeof clearTimeout>[0]);
  Date.now = () => clock.now;

  const pollFor = (tab: Tab) => async (): Promise<PollOutcome> => {
    const t = clock.now;
    stats.sends++;
    tab.sends++;
    // L4 (:220 "at most one request in flight"; context :550 "the lock holder is the sole poller")
    if (tab.inFlight > 0) fail("L4-one-in-flight", `tab ${tab.n} sent with ${tab.inFlight} out`);
    if (!tab.loop.running) fail("L4-sole-poller", `tab ${tab.n} sent while its loop is stopped`);
    if (!tab.open) fail("L4-sole-poller", `closed tab ${tab.n} sent`);
    if (tab.expectSendAt === t) tab.expectSendAt = null;
    if (tab.expectAgain && tab.inFlight === 0) tab.expectAgain = false;
    const f = world.floorAt(t);
    if (t - lastGlobalSend < f) stats.globalUnderFloor++;
    lastGlobalSend = t;
    const { o, throws, rtt } = world.outcome(t);
    tab.inFlight++;
    await new Promise<void>((r) => clock.add(r, rtt, "harness"));
    tab.inFlight--;
    if (o.kind === "ok") {
      // SIM_FLOOR_ORACLE=loop (diagnostic): count only replies that land on a running loop
      if (o.minPollMs !== undefined && (process.env.SIM_FLOOR_ORACLE !== "loop" || tab.loop.running)) tab.floor = o.minPollMs;
      shared = { playing: o.playing, at: clock.now };
    }
    tab.landing = { t: clock.now, o, visible: tab.visible };
    if (tab.expectAgain) {
      tab.expectAgain = false;
      if (tab.loop.running) tab.expectSendAt = clock.now;
    }
    if (throws) throw new Error("network");
    return o;
  };

  // Called just BEFORE the kick (wake / kick / an unseeded start), with the loop about to run.
  const kickExpect = (tab: Tab, viaWake: boolean) => {
    if (tab.inFlight === 0) tab.expectSendAt = clock.now;
    else if (!viaWake) tab.expectAgain = true;
  };

  const open = (visible: boolean) => {
    const n = tabs.length;
    const tab = { n, open: true, visible, isLeader: false, inFlight: 0, floor: 0, landing: null, attributed: new Set(), expectSendAt: null, expectAgain: false, sends: 0, stops: 0, staleFollowerSince: null, shownAsLeaderAt: -Infinity } as unknown as Tab;
    tab.loop = new PollLoop(pollFor(tab), () => tab.visible);
    owner.current = n;
    tab.election = leaderElection(locks, "lb-nowplaying-leader", visible, (lead) => {
      tab.isLeader = lead;
      if (!lead) {
        tab.loop.stop();
        tab.stops++;
        tab.expectSendAt = null;
        tab.expectAgain = false;
        // context's onChange(false): the re-claim of finding 70885-2
        if (tab.visible && clock.now - tab.shownAsLeaderAt < RECLAIM_MS) queueMicrotask(() => tab.election.claim());
        return;
      }
      const s = shared;
      const seed = s && clock.now - s.at < POLL_MS ? { playing: s.playing, at: s.at } : undefined;
      if (!seed && !tab.loop.running) kickExpect(tab, false);
      tab.loop.start(seed);
      const h = (tab.loop as unknown as { timer: number | null }).timer;
      if (seed && h !== null) {
        tab.attributed.add(h);
        checkSeedTimer(tab, h, seed);
      }
    });
    tab.rescue = clock.add(() => {
      if (!tab.open || !tab.visible || tab.isLeader) return;
      const at = shared?.at ?? -Infinity;
      if (clock.now - at > POLL_MS * 4) tab.election.claim();
    }, POLL_MS * 2, "harness", POLL_MS * 2);
    tabs.push(tab);
    return tab;
  };

  const setVisible = (tab: Tab, v: boolean) => {
    if (tab.visible === v) return;
    tab.visible = v;
    if (!v) return;
    // context :428-434 onVisible
    if (tab.isLeader) {
      tab.shownAsLeaderAt = clock.now;
      if (tab.loop.running) kickExpect(tab, true);
      tab.loop.wake();
    } else tab.election.claim();
  };

  const bound = (o: PollOutcome, visible: boolean): number | null => {
    if (o.kind === "error") return o.retryAfterMs !== undefined ? MAX_RETRY_AFTER_MS : MAX_BACKOFF_MS;
    if (o.kind === "skipped") return o.retryInMs;
    const p = o.playing;
    if (!p || !p.isPlaying) return visible ? (p ? PAUSED_MS : IDLE_MS) : null;
    if (visible) return STEADY_MS;
    // hidden: the end poll or a burst re-ask (:77-78, :20-22)
    return Math.max(BURST_GAP_MS, Math.min(Math.max(0, p.durationMs - p.progressMs) + END_MARGIN_MS, MAX_SCHEDULE_MS));
  };

  function checkSeedTimer(tab: Tab, h: number, seed: { playing: PolledPlaying; at: number }) {
    const t = clock.timers.get(h);
    if (!t) return;
    const planned = t.ms + (clock.now - seed.at);
    // L7 floor at a seeded restart (70853, 7dc12679: "a seeded restart ... does not poll under it")
    if (t.ms > 0 && planned < tab.floor) fail("L7-floor", `tab ${tab.n} seeded timer ${t.ms} ms (planned ${planned}) under its floor ${tab.floor}`);
    const b = bound({ kind: "ok", playing: seed.playing }, tab.visible);
    if (b === null) fail("L8-hidden", `tab ${tab.n} hidden seeded start with ${JSON.stringify(seed.playing)} scheduled ${t.ms}`);
    else if (t.ms > 0 && planned > Math.max(tab.floor, b)) fail("L9-ceiling", `tab ${tab.n} seeded planned ${planned} over ${Math.max(tab.floor, b)}`);
  }

  // After each settled step: attribute new loop timers and check the invariants.
  let leaderlessSince: number | null = null;
  let hiddenLeadSince: number | null = null;
  const after = () => {
    for (const tab of tabs) {
      const h = (tab.loop as unknown as { timer: number | null }).timer;
      if (h === null || tab.attributed.has(h)) continue;
      tab.attributed.add(h);
      const t = clock.timers.get(h);
      const L = tab.landing;
      if (!t || !L || L.t !== t.setAt) continue;
      // L7 floor (:60-61 "never under the server's floor"), L9 ceilings, L8 hidden (:77)
      if (t.ms < tab.floor) fail("L7-floor", `tab ${tab.n} timer ${t.ms} under floor ${tab.floor} after ${JSON.stringify(L)}`);
      const b = bound(L.o, L.visible);
      const p = L.o.kind === "ok" ? L.o.playing : null;
      const fl = (x: number) => Math.max(x, tab.floor);
      const toEnd = p ? Math.min(Math.max(0, p.durationMs - p.progressMs) + END_MARGIN_MS, MAX_SCHEDULE_MS) : 0;
      if (b === null) fail("L8-hidden", `tab ${tab.n} hidden, scheduled ${t.ms} after ${JSON.stringify(L)}`);
      // L8: hidden and playing, only the end poll or a burst re-ask (:77-78), never the steady cadence
      else if (!L.visible && p?.isPlaying && p.durationMs > 0 && t.ms !== fl(BURST_GAP_MS) && t.ms !== fl(toEnd))
        fail("L8-hidden", `tab ${tab.n} hidden, scheduled ${t.ms}, not the end poll ${fl(toEnd)} or a burst, after ${JSON.stringify(L)}`);
      else if (L.o.kind === "skipped" ? t.ms < b : t.ms > Math.max(tab.floor, b)) fail("L9-ceiling", `tab ${tab.n} timer ${t.ms} vs bound ${b} floor ${tab.floor} after ${JSON.stringify(L)}`);
    }
    for (const tab of tabs) {
      // K (:62-63, :220-221): a kick polls at once, or once more right after the request out lands
      if (tab.expectSendAt !== null && tab.expectSendAt < clock.now) {
        if (tab.loop.running) fail("K-kick-polls", `tab ${tab.n} kicked at ${tab.expectSendAt}, no send by ${clock.now}`);
        tab.expectSendAt = null;
      }
    }
    if (clock.pendingLockOps()) return;
    const openTabs = tabs.filter((x) => x.open);
    const leaders = openTabs.filter((x) => x.isLeader);
    const running = tabs.filter((x) => x.loop.running);
    // L1 (:344 "One leader per browser")
    if (leaders.length > 1) fail("L1-one-leader", `leaders ${leaders.map((x) => x.n)}`);
    if (running.length > 1) fail("L1-one-leader", `running loops ${running.map((x) => x.n)}`);
    // L2: a leader whenever a tab is open (:344-350, a queued tab "takes over when the stealer closes")
    // (settled: no grant or rejection on its way, so nothing will make a leader without a new event)
    if (openTabs.length > 0 && leaders.length === 0) {
      leaderlessSince ??= clock.now;
      fail("L2-leader-exists", `open ${openTabs.map((x) => `${x.n}${x.visible ? "v" : "h"}`)}, none leads; queue ${locks.queue.length}, holder ${locks.holder ? "set" : "none"}`);
    } else leaderlessSince = null;
    // L3 (:344 "the leader is a VISIBLE tab whenever one exists")
    const anyVisible = openTabs.some((x) => x.visible);
    if (anyVisible && leaders.length === 1 && !leaders[0].visible) {
      hiddenLeadSince ??= clock.now;
      if (!spec.multi) fail("L3-visible-leader", `leader ${leaders[0].n} hidden, visible ${openTabs.filter((x) => x.visible).map((x) => x.n)}`);
    } else hiddenLeadSince = null;
    // L10: context.tsx:541-542 "A visible tab that hasn't applied a fresh state in 4 poll periods
    // takes the lead" — checked every 2 periods (:548), so a visible follower stays one with a
    // state over 4 periods old for at most one check interval plus the lock latency.
    for (const x of openTabs) {
      const stale = clock.now - (shared?.at ?? -Infinity);
      if (x.visible && !x.isLeader && stale > POLL_MS * 4) {
        x.staleFollowerSince ??= clock.now;
        if (clock.now - x.staleFollowerSince > POLL_MS * 2 + spec.lockMax + 1)
          fail("L10-rescue-bound", `tab ${x.n} visible follower with a ${stale} ms old state since ${x.staleFollowerSince}`);
      } else x.staleFollowerSince = null;
    }
    // L6: a visible leader always has a poll scheduled or out (:11-16)
    for (const x of leaders) {
      if (x.visible && x.loop.running && x.inFlight === 0 && (x.loop as unknown as { timer: number | null }).timer === null)
        fail("L6-visible-leader-stalled", `tab ${x.n} visible leader with nothing scheduled, last ${JSON.stringify(x.landing)}`);
    }
  };

  // timers between events also need settle checks for L2's duration bound
  const checkDurations = () => {
    if (leaderlessSince !== null && clock.now - leaderlessSince > 0) {
      stats.leaderlessOpenMs = Math.max(stats.leaderlessOpenMs, clock.now - leaderlessSince);
    }
    if (hiddenLeadSince !== null) stats.hiddenLeaderWithVisibleMs = Math.max(stats.hiddenLeaderWithVisibleMs, clock.now - hiddenLeadSince);
  };

  try {
    for (const ev of spec.events) {
      await clock.runUntil(ev.at, () => {
        after();
        checkDurations();
      });
      const openTabs = tabs.filter((x) => x.open);
      const pickOpen = (w: number) => (openTabs.length ? openTabs[w % openTabs.length] : null);
      if (ev.kind === "open") {
        if (!spec.multi && ev.visible && windowShown && lastVisible?.open) setVisible(lastVisible, false);
        const v = ev.visible && (spec.multi || windowShown);
        const tab = open(v);
        if (!spec.multi && v) lastVisible = tab;
        if (!spec.multi && !windowShown && ev.visible) lastVisible = tab;
      } else if (ev.kind === "close") {
        const tab = pickOpen(ev.which);
        if (tab && openTabs.length > 1) {
          tab.open = false;
          const wasVisible = tab.visible;
          tab.visible = false;
          clock.clear(tab.rescue);
          tab.isLeader = false;
          tab.loop.stop();
          tab.election.dispose();
          // context :568-577 cleanup; the browser then shows a neighbour if the closed tab was shown
          if (!spec.multi && lastVisible === tab) {
            const rest = tabs.filter((x) => x.open);
            lastVisible = rest[rest.length - 1] ?? null;
            if (wasVisible && lastVisible) setVisible(lastVisible, true);
          }
        }
      } else if (ev.kind === "show") {
        const tab = pickOpen(ev.which);
        if (tab) {
          if (lastVisible && lastVisible !== tab && lastVisible.open) setVisible(lastVisible, false);
          windowShown = true;
          lastVisible = tab;
          setVisible(tab, true);
        }
      } else if (ev.kind === "hideAll") {
        windowShown = false;
        for (const x of openTabs) setVisible(x, false);
      } else if (ev.kind === "showWin") {
        if (spec.multi) {
          const tab = pickOpen(0);
          if (tab) setVisible(tab, true);
        } else if (!windowShown && lastVisible?.open) {
          windowShown = true;
          setVisible(lastVisible, true);
        }
      } else if (ev.kind === "flip") {
        const tab = pickOpen(ev.which);
        if (tab) setVisible(tab, !tab.visible);
      } else if (ev.kind === "action") {
        // context :404-407 refresh(): the leader kicks its loop (a follower's one-off fetch is not the loop's)
        const leader = openTabs.find((x) => x.isLeader);
        if (leader && openTabs.some((x) => x.visible)) {
          if (leader.loop.running) kickExpect(leader, false);
          leader.loop.kick();
        }
      }
      await flush();
      after();
      checkDurations();
    }
    await clock.runUntil(spec.horizon, () => {
      after();
      checkDurations();
    });
  } finally {
    for (const x of tabs) {
      x.loop.stop();
      x.election.dispose();
    }
    globalThis.setTimeout = real.setTimeout;
    globalThis.clearTimeout = real.clearTimeout;
    Date.now = real.now;
  }
  return { violations, stats };
}

export const BOUNDS_FOR_REPORT = { BURST_GAP_MS };
