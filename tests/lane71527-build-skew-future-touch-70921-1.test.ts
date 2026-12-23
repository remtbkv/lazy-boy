// Lane 71527, finding 70921-1 (lane 70921's seeded simulation, seed 31337, property P7): a touch
// stamped after `now` (the wall clock stepped back after the user's last pointerdown) held a
// VISIBLE, IDLE tab's build-skew reload until the wall clock caught up with the touch, up to the
// size of the step: over a 6 s poll the reload came 3,660,000 ms of real time after the first
// mismatch instead of 180,000. build-skew.ts:30-32 promises "the streak keeps running, so it fires
// at the next idle or hidden moment instead". Decided fix (lane 71590, DECIDED.md Q35): checkSkew
// clamps the held touch to `now` when it is ahead; evaluateSkew is unchanged.
// Harness: tests/lane71514-now-playing-context-skew.test.ts's (NowPlayingProvider called as a
// function, its effects run in order, FakeBC for the channel, the Web Locks fake for the
// election). A clock step is vi.setSystemTime: Date.now() moves, the timers keep real time.
// Real: the provider, now-playing-poll.ts, build-skew.ts. Stubbed: React's hooks, the uid, the
// play/pause action, metrics-client, fetch, storage, document, window, location,
// requestAnimationFrame, BroadcastChannel, navigator.locks. No network, no store, no Spotify.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { INTERACTION_IDLE_MS, MISMATCH_GRACE_MS } from "@/lib/build-skew";
import { STEADY_MS } from "@/lib/now-playing-poll";

const UID = "u71527";
const MIN = 60_000;
// The provider's steady poll, 15 s from Phase 4a (6 s on main; lane 71710).
const POLL = STEADY_MS;

const state = vi.hoisted(() => ({
  refs: [] as { current: unknown }[],
  effects: [] as (() => void | (() => void))[],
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
vi.mock("@/components/user-context", () => ({ useUid: () => "u71527" }));
vi.mock("@/app/(app)/actions", () => ({ playerSetPlayingAction: async () => ({ ok: true }) }));
vi.mock("@/lib/metrics-client", () => ({ recordAppEvent: () => {} }));

const song = (id: string) => ({
  track: { id, title: id, artist: "Artist", albumImage: null },
  isPlaying: true,
  progressMs: 23_000,
  durationMs: 162_106,
  context: null,
});

class FakeBC {
  constructor(public name: string) {}
  onmessage: ((e: { data: unknown }) => void) | null = null;
  postMessage() {}
  close() {}
}

// The Web Locks stand-in: the first request holds the lock for good (this tab leads and polls).
class FakeLocks {
  private held = false;
  request(_name: string, _opts: unknown, cb: () => Promise<void>) {
    if (this.held) return new Promise<void>(() => {});
    this.held = true;
    return cb();
  }
}

const doc = { visibilityState: "visible", addEventListener: () => {}, removeEventListener: () => {} };
let winListeners: Map<string, (() => void)[]>;
const fireWindow = (type: string) => {
  for (const fn of winListeners.get(type) ?? []) fn();
};
const reload = vi.fn();
// The build id the deployment answers with, on the poll and on /api/build alike.
let deployed: string;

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

const T0 = 1_700_000_000_000;
beforeEach(() => {
  vi.useFakeTimers({ now: T0 });
  reload.mockReset();
  winListeners = new Map();
  deployed = "old";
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
  vi.stubGlobal("requestAnimationFrame", () => 0);
  vi.stubGlobal("navigator", { locks: new FakeLocks() });
  vi.stubGlobal("BroadcastChannel", FakeBC);
  vi.stubGlobal("fetch", async (url: RequestInfo | URL) => {
    if (String(url) === "/api/build") return new Response(JSON.stringify({ build: deployed }), { status: 200 });
    return new Response(JSON.stringify({ playing: song("A"), u: UID, build: deployed }), { status: 200 });
  });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

// A visible tab of build "old": it takes the lead, polls every 6 s and probes /api/build.
async function mount() {
  vi.stubEnv("NEXT_PUBLIC_BUILD_ID", "old");
  vi.resetModules();
  const { NowPlayingProvider } = await import("@/components/now-playing-context");
  state.refs = [];
  state.effects = [];
  NowPlayingProvider({ children: null });
  for (const fn of state.effects) fn();
  await vi.advanceTimersByTimeAsync(0);
}

// Real time, in poll steps, until the tab reloads (null if it never does within `maxMs`).
async function realMsUntilReload(maxMs: number): Promise<number | null> {
  for (let t = 0; t <= maxMs; t += POLL) {
    if (reload.mock.calls.length > 0) return t;
    await vi.advanceTimersByTimeAsync(POLL);
  }
  return null;
}

describe("70921-1: a touch stamped after now does not hold a build-skew reload for the step", () => {
  it("touched, clock stepped back 1 h, then a deploy: the idle visible tab reloads at GRACE, not ~1 h later", async () => {
    await mount();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(reload).not.toHaveBeenCalled();
    fireWindow("pointerdown");
    vi.setSystemTime(Date.now() - 60 * MIN);
    deployed = "new";
    const ms = await realMsUntilReload(70 * MIN);
    console.log(`[70921-1] reload came ${ms} ms of real time after the deploy`);
    expect(ms).not.toBeNull();
    // the first mismatching poll is at most one poll after the deploy, the reload GRACE after it
    expect(ms!).toBeLessThanOrEqual(MISMATCH_GRACE_MS + 2 * POLL);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("control: the same run with no clock step reloads at GRACE", async () => {
    await mount();
    await vi.advanceTimersByTimeAsync(30_000);
    fireWindow("pointerdown");
    deployed = "new";
    const ms = await realMsUntilReload(70 * MIN);
    expect(ms).not.toBeNull();
    expect(ms!).toBeGreaterThanOrEqual(MISMATCH_GRACE_MS);
    expect(ms!).toBeLessThanOrEqual(MISMATCH_GRACE_MS + 2 * POLL);
  });

  // The step (30 s) outlasts the poll gap, so the touch is still ahead at the next check. Read
  // as idle (the rejected option) the tab would reload ~48 s after the click; unclamped, ~90 s.
  it("a touch just before a 30 s step back holds the reload 60 s of real time, not longer (never yank the page)", async () => {
    await mount();
    await vi.advanceTimersByTimeAsync(30_000);
    deployed = "new";
    await vi.advanceTimersByTimeAsync(MISMATCH_GRACE_MS - 12_000); // the streak is nearly due
    expect(reload).not.toHaveBeenCalled();
    fireWindow("pointerdown");
    vi.setSystemTime(Date.now() - 30_000);
    const ms = await realMsUntilReload(10 * MIN);
    console.log(`[70921-1 guard] reload came ${ms} ms of real time after the touch`);
    expect(ms).not.toBeNull();
    expect(ms!).toBeGreaterThanOrEqual(INTERACTION_IDLE_MS);
    expect(ms!).toBeLessThanOrEqual(INTERACTION_IDLE_MS + 2 * POLL);
  });
});
