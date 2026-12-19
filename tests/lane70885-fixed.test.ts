// Lane 70885: fixed-seed cases for the findings of the random simulation (REPORT.md). Each is
// red at main ad948dbe. 70885-1: a reply that lands after stop() is dropped with its floor.
// 70885-2: a leader shown again before its steal's rejection arrives keeps the lead from no one.
// Landed by lane 70962 with the fixes (70885-1 in PollLoop.run, 70885-2 as the provider's
// re-claim, RECLAIM_MS), plus cases that run the real provider (the 70885-2 provider describe,
// the harness of tests/lane70160-now-playing-provider-wiring.test.ts in small).
import { afterEach, describe, expect, it, vi } from "vitest";
import { PollLoop, RECLAIM_MS, leaderElection, type PolledPlaying, type PollOutcome } from "@/lib/now-playing-poll";
import { AsyncLocks, Clock, runCase, type CaseSpec } from "./lane70885-sim-harness";

const song = (progressMs: number): PolledPlaying => ({ track: { id: "a" }, isPlaying: true, progressMs, durationMs: 200_000 });

// The provider cases call NowPlayingProvider as a function and run its effects (lane 70160's way).
const prov = vi.hoisted(() => ({
  refs: [] as { current: unknown }[],
  effects: [] as (() => void | (() => void))[],
}));
vi.mock("react", async (orig) => {
  const real = await orig<typeof import("react")>();
  return {
    ...real,
    useEffect: (fn: () => void | (() => void)) => {
      prov.effects.push(fn);
    },
    useRef: (v: unknown) => {
      const r = { current: v };
      prov.refs.push(r);
      return r;
    },
    useState: (v: unknown) => [v, (x: unknown) => (prov.refs[1].current = x)],
    useCallback: (fn: unknown) => fn,
  };
});
vi.mock("@/components/user-context", () => ({ useUid: () => "u70885" }));
vi.mock("@/app/(app)/actions", () => ({ playerSetPlayingAction: async () => ({ ok: true }) }));

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("70885-1: a reply landing after stop() loses its floor (now-playing-poll.ts:296)", () => {
  it("hand case: economy's 30 s floor from the request out at the stop holds the seeded restart", async () => {
    vi.useFakeTimers({ now: 0 });
    const sent: number[] = [];
    const loop = new PollLoop(
      () => {
        sent.push(Date.now());
        return new Promise<PollOutcome>((r) => setTimeout(() => r({ kind: "ok", playing: song(10_000 + Date.now()), minPollMs: 30_000 }), 300));
      },
      () => true,
    );
    loop.start(); // leader, polls at 0
    await vi.advanceTimersByTimeAsync(100);
    loop.stop(); // the lead moves while the request is out
    await vi.advanceTimersByTimeAsync(200); // the reply lands at 300 with the 30 s floor
    loop.start({ playing: song(10_300), at: 300 }); // the lead comes back with that fresh state
    await vi.advanceTimersByTimeAsync(40_000);
    loop.stop();
    // :60-61 "never under the server's floor": the next scheduled poll is 30 s after the reply
    expect(sent).toEqual([0, 30_300]);
  });

  it("control: the same restart with the reply landed before the stop keeps the floor (7dc12679)", async () => {
    vi.useFakeTimers({ now: 0 });
    const sent: number[] = [];
    const loop = new PollLoop(
      () => {
        sent.push(Date.now());
        return new Promise<PollOutcome>((r) => setTimeout(() => r({ kind: "ok", playing: song(10_000 + Date.now()), minPollMs: 30_000 }), 300));
      },
      () => true,
    );
    loop.start();
    await vi.advanceTimersByTimeAsync(400);
    loop.stop();
    loop.start({ playing: song(10_300), at: 300 });
    await vi.advanceTimersByTimeAsync(40_000);
    loop.stop();
    expect(sent).toEqual([0, 30_300]);
  });

  // Lane 70999, finding 70991-4 (lane 70991's probe): the stopped branch's 0 floor at
  // now-playing-poll.ts:299-300. A reply after stop() with the route's normal-mode 0 clears
  // economy's floor, so a truthy check there (lane 70991's mut_6) goes red.
  it("economy's 30 s floor, then a reply after the stop with minPollMs 0: the restart polls under 30 s", async () => {
    vi.useFakeTimers({ now: 0 });
    const sent: number[] = [];
    const floors = [30_000, 0];
    const loop = new PollLoop(
      () => {
        sent.push(Date.now());
        const minPollMs = floors[Math.min(sent.length - 1, floors.length - 1)];
        return new Promise<PollOutcome>((r) => setTimeout(() => r({ kind: "ok", playing: song(10_000 + Date.now()), minPollMs }), 300));
      },
      () => true,
    );
    loop.start(); // polls at 0, reply at 300 sets the 30 s floor, next poll at 30,300
    await vi.advanceTimersByTimeAsync(30_400);
    loop.stop(); // the second request is out
    await vi.advanceTimersByTimeAsync(200); // its reply lands at 30,600 with minPollMs 0
    loop.start({ playing: song(40_600), at: 30_600 });
    await vi.advanceTimersByTimeAsync(40_000);
    loop.stop();
    expect(sent.slice(0, 2)).toEqual([0, 30_300]);
    expect(sent[2]).toBeLessThan(30_600 + 30_000);
  });

  // Shrunk by the simulator: seed 1213 (case 123), lock latency 0; a 60 s floor, a 503 next.
  it("simulator case, seed 1213: no scheduled poll under the tab's floor", async () => {
    const spec: CaseSpec = {"worldSeed":1570523606,"multi":false,"horizon":178212,"events":[{"at":0,"kind":"open","visible":true},{"at":30582,"kind":"open","visible":false},{"at":69992,"kind":"action"},{"at":69996,"kind":"open","visible":true},{"at":81390,"kind":"show","which":7},{"at":82841,"kind":"show","which":6},{"at":96074,"kind":"show","which":1}],"lockMax":0};
    const { violations } = await runCase(spec);
    expect(violations.filter((v) => v.prop === "L7-floor" || v.prop === "L9-ceiling")).toEqual([]);
  });
});

describe("70885-2: the leader is a visible tab whenever one exists (now-playing-poll.ts:331)", () => {
  it("hand case: open a foreground tab, return to the first within the lock latency", async () => {
    const clock = new Clock();
    const flush = () => new Promise<void>((r) => setImmediate(r));
    const locks = new AsyncLocks(clock, () => 10, { current: 0 });
    type T = { visible: boolean; leader: boolean; shownAsLeaderAt: number; election: ReturnType<typeof leaderElection> | null };
    // now-playing-context.tsx's onChange, with lane 70962's re-claim on a visible stand-down
    const tab = (visible: boolean) => {
      const t: T = { visible, leader: false, shownAsLeaderAt: -Infinity, election: null };
      t.election = leaderElection(locks, "lb-nowplaying-leader", visible, (lead) => {
        t.leader = lead;
        if (!lead && t.visible && clock.now - t.shownAsLeaderAt < RECLAIM_MS) queueMicrotask(() => t.election!.claim());
      });
      return t;
    };
    // now-playing-context.tsx's onVisible: the leader notes the time and wakes its loop, a follower claims
    const show = (t: T) => {
      t.visible = true;
      if (t.election!.isLeader()) t.shownAsLeaderAt = clock.now;
      else t.election!.claim();
    };
    const a = tab(true);
    await clock.runUntil(20, () => {});
    await flush();
    expect(a.leader).toBe(true);
    a.visible = false; // t=20: a new tab opens in front and steals (grant and rejection due at 30)
    const b = tab(true);
    await clock.runUntil(23, () => {});
    b.visible = false; // t=23: back to the first tab, before its steal's rejection lands
    show(a);
    await clock.runUntil(1_000, () => {});
    await flush();
    expect({ aVisible: a.visible, aLeads: a.leader, bVisible: b.visible, bLeads: b.leader }).toEqual({ aVisible: true, aLeads: true, bVisible: false, bLeads: false });
    a.election!.dispose();
    b.election!.dispose();
  });

  it("control: the same return after the rejection lands hands the lead back", async () => {
    const clock = new Clock();
    const flush = () => new Promise<void>((r) => setImmediate(r));
    const locks = new AsyncLocks(clock, () => 10, { current: 0 });
    const tab = (visible: boolean) => {
      const t = { visible, leader: false, election: null as ReturnType<typeof leaderElection> | null };
      t.election = leaderElection(locks, "lb-nowplaying-leader", visible, (lead) => (t.leader = lead));
      return t;
    };
    const a = tab(true);
    await clock.runUntil(20, () => {});
    await flush();
    a.visible = false;
    const b = tab(true);
    await clock.runUntil(60, () => {});
    await flush();
    b.visible = false;
    a.visible = true;
    if (!a.election!.isLeader()) a.election!.claim();
    await clock.runUntil(1_000, () => {});
    await flush();
    expect({ aLeads: a.leader, bLeads: b.leader }).toEqual({ aLeads: true, bLeads: false });
    a.election!.dispose();
    b.election!.dispose();
  });

  // 70885-3: two windows. The second window's tab leads; minimizing that window hides it, and the
  // first window's visible tab gets no visibilitychange, so nothing claims until the provider's
  // staleness rescue (context.tsx:538-548, a state over 24 s old, checked every 12 s).
  // Lane 70962 took the doc fix: now-playing-poll.ts's leaderElection comment and
  // NOW_PLAYING_LATENCY.md §7 name this exception, and this case pins it (the rescue's claim is
  // the provider case "70885-3 pin" below).
  it("70885-3 pin: two windows, the leading window minimized; the visible tab follows until the rescue claims", async () => {
    const clock = new Clock();
    const flush = () => new Promise<void>((r) => setImmediate(r));
    const locks = new AsyncLocks(clock, () => 1, { current: 0 });
    const tab = (visible: boolean) => {
      const t = { visible, leader: false, election: null as ReturnType<typeof leaderElection> | null };
      t.election = leaderElection(locks, "lb-nowplaying-leader", visible, (lead) => (t.leader = lead));
      return t;
    };
    const a = tab(true); // window 1
    await clock.runUntil(10, () => {});
    await flush();
    const b = tab(true); // window 2, opened visible: steals
    await clock.runUntil(20, () => {});
    await flush();
    b.visible = false; // window 2 minimized (a hidden tab claims nothing, :356)
    await clock.runUntil(20_000, () => {});
    await flush();
    // the documented exception: no visibilitychange in window 1, so the hidden tab still leads
    expect({ aVisible: a.visible, aLeads: a.leader, bVisible: b.visible, bLeads: b.leader }).toEqual({ aVisible: true, aLeads: false, bVisible: false, bLeads: true });
    a.election!.claim(); // what the staleness rescue does
    await clock.runUntil(20_100, () => {});
    await flush();
    expect({ aLeads: a.leader, bLeads: b.leader }).toEqual({ aLeads: true, bLeads: false });
    a.election!.dispose();
    b.election!.dispose();
  });

  // Shrunk by the simulator: seed 1213 (case 159), lock latency up to 20 ms, one window.
  it("simulator case, seed 1213: no hidden leader while a tab is visible", async () => {
    const spec: CaseSpec = {"worldSeed":94414089,"multi":false,"horizon":997,"events":[{"at":0,"kind":"open","visible":true},{"at":21,"kind":"open","visible":true},{"at":23,"kind":"show","which":0}],"lockMax":20};
    const { violations } = await runCase(spec);
    expect(violations.filter((v) => v.prop === "L3-visible-leader")).toEqual([]);
  });
});

// The real provider (now-playing-context.tsx) as tab A; tab B is a bare leaderElection on the same
// locks. A steal's rejection reaches the old holder STEAL_LAG_MS after the steal.
describe("70885-2 through the provider: the re-claim on a visible stand-down", () => {
  const UID = "u70885";
  const lockName = `lb-nowplaying-leader@${UID}`;
  const STEAL_LAG_MS = 10;
  type Entry = { cb: () => Promise<void>; resolve: () => void; reject: (e: unknown) => void };
  class LaggedLocks {
    private holder: Entry | null = null;
    private queue: Entry[] = [];
    request(_name: string, opts: { signal?: AbortSignal; steal?: boolean }, cb: () => Promise<void>) {
      return new Promise<void>((resolve, reject) => {
        const e = { cb, resolve, reject };
        if (opts.steal) {
          const h = this.holder;
          if (h) setTimeout(() => h.reject(new DOMException("stolen", "AbortError")), STEAL_LAG_MS);
          this.holder = null;
          this.grant(e);
          return;
        }
        if (!this.holder) {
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
    private grant(e: Entry) {
      this.holder = e;
      void e.cb().then(() => {
        if (this.holder !== e) return;
        this.holder = null;
        e.resolve();
        const n = this.queue.shift();
        if (n) this.grant(n);
      });
    }
  }
  class SilentBC {
    onmessage: unknown = null;
    postMessage() {}
    close() {}
  }
  const memoryStorage = () => {
    const m = new Map<string, string>();
    return {
      get length() {
        return m.size;
      },
      key: (i: number) => [...m.keys()][i] ?? null,
      getItem: (k: string) => m.get(k) ?? null,
      setItem: (k: string, v: string) => void m.set(k, String(v)),
      removeItem: (k: string) => void m.delete(k),
    };
  };

  // Mount A visible (it takes the lead and polls); returns A's poll times, its visibility
  // listener, and the locks for tab B.
  async function mountA() {
    vi.useFakeTimers({ now: 1_000_000 });
    const listeners: (() => void)[] = [];
    const doc = { visibilityState: "visible", addEventListener: (_t: string, fn: () => void) => listeners.push(fn), removeEventListener: () => {} };
    const locks = new LaggedLocks();
    const npCalls: number[] = [];
    vi.stubGlobal("localStorage", memoryStorage());
    vi.stubGlobal("sessionStorage", memoryStorage());
    vi.stubGlobal("document", doc);
    vi.stubGlobal("window", { addEventListener: () => {}, removeEventListener: () => {} });
    vi.stubGlobal("location", { reload: () => {} });
    vi.stubGlobal("requestAnimationFrame", () => 0);
    vi.stubGlobal("navigator", { locks });
    vi.stubGlobal("BroadcastChannel", SilentBC);
    vi.stubGlobal("fetch", async (url: RequestInfo | URL) => {
      if (String(url) === "/api/build") return new Response("{}", { status: 200 });
      npCalls.push(Date.now());
      const playing = { track: { id: "a", title: "a", artist: "x", albumImage: null }, isPlaying: true, progressMs: 10_000, durationMs: 200_000, context: null };
      return new Response(JSON.stringify({ playing, u: UID }), { status: 200 });
    });
    vi.resetModules();
    const { NowPlayingProvider } = await import("@/components/now-playing-context");
    prov.refs = [];
    prov.effects = [];
    NowPlayingProvider({ children: null });
    for (const fn of prov.effects) fn();
    await vi.advanceTimersByTimeAsync(0);
    // A's tab goes behind another and comes back: the provider's visibilitychange handler
    const showA = () => {
      doc.visibilityState = "visible";
      for (const fn of listeners) fn();
    };
    const hideA = () => {
      doc.visibilityState = "hidden";
    };
    return { npCalls, showA, hideA, locks };
  }
  const tabB = (locks: LaggedLocks) => {
    const b = { leads: false };
    leaderElection(locks, lockName, true, (lead) => (b.leads = lead));
    return b;
  };

  it("A shown again while B's steal is on its way takes the lead back, and polls", async () => {
    const { npCalls, showA, hideA, locks } = await mountA();
    expect(npCalls).toHaveLength(1); // A leads
    await vi.advanceTimersByTimeAsync(1_000);
    hideA();
    const b = tabB(locks); // B opens in front and steals; A hears it STEAL_LAG_MS later
    expect(b.leads).toBe(true);
    await vi.advanceTimersByTimeAsync(3);
    showA(); // back to A before the rejection lands: A still thinks it leads
    await vi.advanceTimersByTimeAsync(100);
    const before = npCalls.length;
    await vi.advanceTimersByTimeAsync(16_000); // A visible and playing: the 15 s cadence (6 s before Phase 4a)
    expect({ bLeads: b.leads, aPolled: npCalls.length > before }).toEqual({ bLeads: false, aPolled: true });
  });

  it(`a visible stand-down over RECLAIM_MS after A was shown is a real steal (the two-window rescue): B keeps it`, async () => {
    const { showA, locks } = await mountA();
    await vi.advanceTimersByTimeAsync(1_000);
    showA(); // A, the leader, comes into view
    await vi.advanceTimersByTimeAsync(RECLAIM_MS + 500);
    const b = tabB(locks); // another window's visible tab claims; A stays visible
    await vi.advanceTimersByTimeAsync(100);
    expect(b.leads).toBe(true);
  });

  // Lane 70962's mutant run: these two pin the re-claim's visibility check and its microtask.
  it("A shown as leader, then hidden within RECLAIM_MS as B steals: A does not take the lead back while hidden", async () => {
    const { showA, hideA, locks } = await mountA();
    await vi.advanceTimersByTimeAsync(1_000);
    showA();
    await vi.advanceTimersByTimeAsync(200);
    hideA(); // the user switches to B, which claims
    const b = tabB(locks);
    await vi.advanceTimersByTimeAsync(100);
    expect(b.leads).toBe(true);
  });

  it("after the re-claim a later steal still makes A stand down, so showing A again claims", async () => {
    const { showA, hideA, locks } = await mountA();
    await vi.advanceTimersByTimeAsync(1_000);
    hideA();
    const b = tabB(locks);
    await vi.advanceTimersByTimeAsync(3);
    showA(); // the race of the first case: A takes the lead back
    await vi.advanceTimersByTimeAsync(100);
    expect(b.leads).toBe(false);
    await vi.advanceTimersByTimeAsync(2_000);
    hideA();
    const c = tabB(locks); // a third tab steals in front
    await vi.advanceTimersByTimeAsync(100);
    expect(c.leads).toBe(true);
    await vi.advanceTimersByTimeAsync(2_000);
    showA(); // A, a follower now, claims; C stands down
    await vi.advanceTimersByTimeAsync(100);
    expect(c.leads).toBe(false);
  });

  // The doc fix of 70885-3: across two windows the visible tab follows a hidden leader until it
  // goes 4 x STEADY_MS without a fresh state and the rescue (checked every 2 x STEADY_MS) claims:
  // 60 s and 30 s from Phase 4a (24 s and 12 s before).
  it("70885-3 pin: two windows, A visible follows hidden B until the staleness rescue, then leads", async () => {
    const { npCalls, locks } = await mountA(); // A polls at 0 and applies that state
    await vi.advanceTimersByTimeAsync(1_000);
    const b = tabB(locks); // window 2's tab steals; A, still visible, stands down (not shown as leader)
    await vi.advanceTimersByTimeAsync(100);
    expect(b.leads).toBe(true); // window 2 is then minimized: B leads hidden, nothing reaches A
    await vi.advanceTimersByTimeAsync(60_000);
    expect(npCalls).toHaveLength(1); // 61 s: A has not polled (the 60 s check found its state 60 s old, not over)
    await vi.advanceTimersByTimeAsync(30_000); // the 90 s tick finds A's state over 60 s old
    expect({ bLeads: b.leads, aPolls: npCalls.length }).toEqual({ bLeads: false, aPolls: 2 });
  });
});
