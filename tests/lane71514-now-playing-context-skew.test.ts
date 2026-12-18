// Lane 71514: the provider wiring that seeded random mutants at 12c0887a showed no test holds
// (lane 71405's findings 71405-1, 71405-4, 71405-5), in the harness of
// tests/lane70160-now-playing-provider-wiring.test.ts: NowPlayingProvider called as a function,
// its effects run in order, FakeBC for the channel and the Web Locks fake for the election.
// 71405-1: a follower applies a relayed build id it has confirmed (onRelayed → checkSkew), a
// pointerdown defers the skew reload 60 s (the `touch` listener), and a non-OK /api/build answer
// leaves the held probe reading's date alone (probeCurrentBuild's `if (!res.ok) return;`).
// 71405-4: a window "focus" on a visible follower claims the lead (window focus → onVisible).
// 71405-5: playOptimistic moves playingAt() to the call and, given startedAt, records one in-app
// np-change after the frame; without startedAt it records none.
// Real: the provider, now-playing-poll.ts, build-skew.ts, np-change.ts, user-storage.ts.
// Stubbed: React's hooks, the uid, the play/pause action, metrics-client's recordAppEvent, fetch,
// localStorage, document, window, location, requestAnimationFrame, BroadcastChannel, navigator.locks.
// No network, no store, no Spotify.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { INTERACTION_IDLE_MS, MISMATCH_GRACE_MS, PROBE_EVERY_MS } from "@/lib/build-skew";

const UID = "u71514";

const state = vi.hoisted(() => ({
  refs: [] as { current: unknown }[],
  effects: [] as (() => void | (() => void))[],
  events: [] as { event: string; meta?: string }[],
}));

vi.mock("react", async (orig) => {
  const real = await orig<typeof import("react")>();
  return {
    ...real,
    useEffect: (fn: () => void | (() => void)) => {
      state.effects.push(fn);
    },
    useRef: (v: unknown) => {
      const r = { current: v };
      state.refs.push(r);
      return r;
    },
    useState: (v: unknown) => [v, (x: unknown) => (state.refs[1].current = x)],
    useCallback: (fn: unknown) => fn,
  };
});
vi.mock("@/components/user-context", () => ({ useUid: () => "u71514" }));
vi.mock("@/app/(app)/actions", () => ({ playerSetPlayingAction: async () => ({ ok: true }) }));
vi.mock("@/lib/metrics-client", () => ({
  recordAppEvent: (event: string, meta?: string) => {
    state.events.push({ event, meta });
  },
}));

const song = (id: string) => ({
  track: { id, title: id, artist: "Artist", albumImage: null },
  isPlaying: true,
  progressMs: 23_000,
  durationMs: 162_106,
  context: null,
});

class FakeBC {
  static last: FakeBC | null = null;
  posted: { type: string; at?: number; authAt?: number }[] = [];
  onmessage: ((e: { data: unknown }) => void) | null = null;
  constructor(public name: string) {
    FakeBC.last = this;
  }
  postMessage(m: { type: string; at?: number; authAt?: number }) {
    this.posted.push(m);
  }
  close() {}
  deliver(data: unknown) {
    this.onmessage?.({ data });
  }
}

// The Web Locks stand-in of tests/now-playing-poll.test.ts, with the holder's callback readable.
type LockEntry = { cb: () => Promise<void>; resolve: () => void; reject: (e: unknown) => void };
class FakeLocks {
  holderCb: (() => Promise<void>) | null = null;
  private holder: { reject: (e: unknown) => void; resolve: () => void } | null = null;
  private queue: LockEntry[] = [];
  request(_name: string, opts: { signal?: AbortSignal; steal?: boolean }, cb: () => Promise<void>) {
    return new Promise<void>((resolve, reject) => {
      const entry = { cb, resolve, reject };
      if (opts.steal) {
        this.holder?.reject(new DOMException("stolen", "AbortError"));
        this.holder = null;
        this.grant(entry);
        return;
      }
      if (!this.holder) {
        this.grant(entry);
        return;
      }
      this.queue.push(entry);
      opts.signal?.addEventListener("abort", () => {
        const i = this.queue.indexOf(entry);
        if (i >= 0) {
          this.queue.splice(i, 1);
          reject(new DOMException("aborted", "AbortError"));
        }
      });
    });
  }
  private grant(entry: LockEntry) {
    const h = { reject: entry.reject, resolve: entry.resolve };
    this.holder = h;
    this.holderCb = entry.cb;
    void entry.cb().then(() => {
      if (this.holder !== h) return;
      this.holder = null;
      this.holderCb = null;
      entry.resolve();
      const next = this.queue.shift();
      if (next) this.grant(next);
    });
  }
}

const doc = { visibilityState: "visible", addEventListener: () => {}, removeEventListener: () => {} };
// The provider's window listeners by event type, so a test can fire "focus" or "pointerdown".
let winListeners: Map<string, (() => void)[]>;
const fireWindow = (type: string) => {
  for (const fn of winListeners.get(type) ?? []) fn();
};
const reload = vi.fn();
let locks: FakeLocks;
let frames: (() => void)[];
// /api/build's answer for each probe, in order (the last one repeats).
let buildAnswers: { status: number; body: unknown }[];
let buildCalls: number[];

function memoryStorage() {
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
}

const T0 = 1_000_000;
beforeEach(() => {
  vi.useFakeTimers({ now: T0 });
  state.events = [];
  reload.mockReset();
  locks = new FakeLocks();
  frames = [];
  winListeners = new Map();
  buildAnswers = [{ status: 200, body: {} }];
  buildCalls = [];
  doc.visibilityState = "visible";
  vi.stubGlobal("localStorage", memoryStorage());
  vi.stubGlobal("sessionStorage", memoryStorage());
  vi.stubGlobal("document", doc);
  vi.stubGlobal("window", {
    addEventListener: (type: string, fn: () => void) => {
      winListeners.set(type, [...(winListeners.get(type) ?? []), fn]);
    },
    removeEventListener: () => {},
  });
  vi.stubGlobal("location", { reload });
  vi.stubGlobal("requestAnimationFrame", (fn: () => void) => {
    frames.push(fn);
    return frames.length;
  });
  vi.stubGlobal("navigator", { locks });
  vi.stubGlobal("BroadcastChannel", FakeBC);
  vi.stubGlobal("fetch", async (url: RequestInfo | URL) => {
    if (String(url) === "/api/build") {
      buildCalls.push(Date.now());
      const a = buildAnswers[Math.min(buildCalls.length, buildAnswers.length) - 1];
      return new Response(JSON.stringify(a.body), { status: a.status });
    }
    return new Response(JSON.stringify({ playing: song("A"), u: UID }), { status: 200 });
  });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

type Value = {
  playingAt: () => number;
  playOptimistic: (t: ReturnType<typeof song>["track"], d?: number, startedAt?: number) => void;
};

// A visible tab: it takes the lead and polls (and probes /api/build) at once.
async function mount(build = "old") {
  vi.stubEnv("NEXT_PUBLIC_BUILD_ID", build);
  FakeBC.last = null;
  vi.resetModules();
  const { NowPlayingProvider } = await import("@/components/now-playing-context");
  state.refs = [];
  state.effects = [];
  const el = NowPlayingProvider({ children: null }) as unknown as { props: { value: Value } };
  for (const fn of state.effects) fn();
  await vi.advanceTimersByTimeAsync(0);
  return { value: el.props.value, bc: FakeBC.last as unknown as FakeBC };
}
const lockName = `lb-nowplaying-leader@${UID}`;
// Another window takes the lock and never lets go: this tab is now a visible follower.
const otherCb = () => new Promise<void>(() => {});
async function loseLead() {
  locks.request(lockName, { steal: true }, otherCb).catch(() => {});
  await vi.advanceTimersByTimeAsync(0);
  expect(locks.holderCb).toBe(otherCb);
}

describe("71405-1: build-skew wiring in the provider", () => {
  // The follower's own first probe (as leader, at T0) answers "new": the mismatch is confirmed.
  // From then on it only hears the other tab's states, every 6 s, each relaying "new".
  async function confirmedFollower() {
    buildAnswers = [{ status: 200, body: { build: "new" } }];
    const { bc } = await mount("old");
    expect(buildCalls).toEqual([T0]);
    await loseLead();
    const relay = () =>
      bc.deliver({ type: "state", playing: song("A"), at: Date.now(), build: "new", authBuild: "new", authAt: Date.now() });
    return { relay };
  }
  async function relayFor(relay: () => void, ms: number) {
    for (let t = 0; t < ms; t += 6_000) {
      relay();
      await vi.advanceTimersByTimeAsync(6_000);
    }
  }

  it("a follower fed relayed {build new} with BUILD_ID old reloads within 8 min (onRelayed → checkSkew)", async () => {
    const { relay } = await confirmedFollower();
    await relayFor(relay, 8 * 60_000);
    expect(buildCalls).toEqual([T0]); // no probe of its own after the first: only the relays can reload it
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("a pointerdown just before the grace ends holds the reload 60 s", async () => {
    const { relay } = await confirmedFollower();
    await relayFor(relay, MISMATCH_GRACE_MS - 6_000); // relays up to T0 + 2:54
    fireWindow("pointerdown");
    const touchedAt = Date.now();
    await relayFor(relay, INTERACTION_IDLE_MS - 6_000);
    expect(reload).not.toHaveBeenCalled(); // under a minute since the click: still deferred
    await relayFor(relay, 30_000);
    expect(reload).toHaveBeenCalledTimes(1);
    expect(Date.now() - touchedAt).toBeGreaterThanOrEqual(INTERACTION_IDLE_MS);
  });

  it("a 503 {} from /api/build leaves the next broadcast's authAt unchanged", async () => {
    buildAnswers = [
      { status: 200, body: { build: "old" } },
      { status: 503, body: {} },
    ];
    const { bc } = await mount("old"); // the visible leader: polls every 6 s, probes every 5 min
    await vi.advanceTimersByTimeAsync(PROBE_EVERY_MS + 30_000);
    expect(buildCalls.length).toBeGreaterThanOrEqual(2);
    const failedAt = buildCalls[1];
    const after = bc.posted.filter((m) => m.type === "state" && (m.at ?? 0) > failedAt);
    expect(after.length).toBeGreaterThan(0);
    expect(after.map((m) => m.authAt)).toEqual(after.map(() => T0));
  });
});

describe("71405-4: a window focus on a visible follower claims the lead", () => {
  it("fires the window focus listener and holds the lock on the next tick", async () => {
    await mount();
    await loseLead();
    fireWindow("focus");
    await vi.advanceTimersByTimeAsync(0);
    expect(locks.holderCb).not.toBe(otherCb);
    expect(locks.holderCb).not.toBeNull();
  });

  it("control: without the focus the other window keeps the lock", async () => {
    await mount();
    await loseLead();
    await vi.advanceTimersByTimeAsync(0);
    expect(locks.holderCb).toBe(otherCb);
  });
});

describe("71405-5: playOptimistic's bookkeeping", () => {
  const inApp = () => state.events.filter((e) => e.event === "np-change" && e.meta?.startsWith("path=in-app|"));
  const runFrames = () => {
    const fs = frames;
    frames = [];
    for (const f of fs) f();
  };

  it("playOptimistic(track, 200000, t0) makes playingAt() the call time and records one in-app np-change after the frame", async () => {
    const { value } = await mount(); // its poll at T0 applies A: playingAt() is T0
    expect(value.playingAt()).toBe(T0);
    runFrames();
    await vi.advanceTimersByTimeAsync(5_000);
    const t0 = Date.now() - 400; // the action went out 400 ms ago
    value.playOptimistic(song("B").track, 200_000, t0);
    expect(value.playingAt()).toBe(T0 + 5_000);
    expect(inApp()).toEqual([]);
    runFrames();
    expect(inApp()).toHaveLength(1);
  });

  it("playOptimistic(track) records none", async () => {
    const { value } = await mount();
    runFrames();
    await vi.advanceTimersByTimeAsync(5_000);
    value.playOptimistic(song("B").track);
    expect(value.playingAt()).toBe(T0 + 5_000);
    runFrames();
    expect(inApp()).toEqual([]);
  });
});
