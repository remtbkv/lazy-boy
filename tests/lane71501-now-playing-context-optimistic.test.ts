// Lane 71501, findings 71405-2 and 71405-3 (seeded random mutants 22 and 26 over
// src/components/now-playing-context.tsx at 12c0887a survived the full suite).
// 71405-2: toggle()'s optimistic flip (`setPlaying(optimistic);`) is what the chip shows before
// the action answers, and what a second tap inside the 2 s window reads (`!cur.isPlaying`).
// 71405-3: the provider's cross-tab post (`bcRef.current?.postMessage(msg);`) is what carries the
// leader's poll answers and a follower's Save Queue hold to the other tabs.
// The harness is lane 70160's (tests/lane70160-now-playing-provider-wiring.test.ts): the provider
// is called as a function, its effects run in order after the call, and setPlaying writes
// playingRef as React's [playing] effect would. Here the React stand-in keeps one record per
// mounted provider, so two providers (two tabs, each a fresh module instance) run side by side
// on one fake BroadcastChannel bus and one Web Locks fake.
// Real: now-playing-context.tsx's provider, now-playing-poll.ts, user-storage.ts, build-skew.ts,
// home-recovery.ts. Stubbed: React's hooks, the uid, the play/pause server action (held until
// the test answers it), fetch, localStorage, document, window, location, requestAnimationFrame,
// BroadcastChannel and navigator.locks. No network, no store, no Spotify.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const UID = "u71501";

type Inst = { refs: { current: unknown }[]; effects: (() => void | (() => void))[]; shown: unknown[] };

const state = vi.hoisted(() => ({
  cur: null as null | { refs: { current: unknown }[]; effects: (() => void | (() => void))[]; shown: unknown[] },
  actionArgs: [] as boolean[],
  actionAnswer: [] as (() => void)[],
}));

vi.mock("react", async (orig) => {
  const real = await orig<typeof import("react")>();
  return {
    ...real,
    useEffect: (fn: () => void | (() => void)) => {
      state.cur!.effects.push(fn);
    },
    useRef: (v: unknown) => {
      const r = { current: v };
      state.cur!.refs.push(r);
      return r;
    },
    // setPlaying: record what this provider's bar would show and keep its playingRef current,
    // as the provider's [playing] effect does after a render.
    useState: (v: unknown) => {
      const inst = state.cur!;
      return [
        v,
        (x: unknown) => {
          inst.shown.push(x);
          inst.refs[1].current = x;
        },
      ];
    },
    useCallback: (fn: unknown) => fn,
  };
});
vi.mock("@/components/user-context", () => ({ useUid: () => "u71501" }));
// The action stays out until the test answers it, so a test can look at the bar mid-flight.
vi.mock("@/app/(app)/actions", () => ({
  playerSetPlayingAction: (_uid: string, p: boolean) => {
    state.actionArgs.push(p);
    return new Promise<{ ok: boolean }>((res) => state.actionAnswer.push(() => res({ ok: true })));
  },
}));

type Song = { track: { id: string; title: string; artist: string; albumImage: null }; isPlaying: boolean; progressMs: number; durationMs: number; context: null };
const song = (id: string, progressMs = 23_000, durationMs = 162_106, isPlaying = true): Song => ({
  track: { id, title: id, artist: "Artist", albumImage: null },
  isPlaying,
  progressMs,
  durationMs,
  context: null,
});
const idsOf = (inst: Inst) => inst.shown.map((s) => (s as Song | null)?.track.id ?? null);
const lastOf = (inst: Inst) => inst.shown[inst.shown.length - 1] as Song | null | undefined;

let respond: (n: number) => { status?: number; body?: unknown };
let npCalls: number[] = [];

// One bus for every channel of a name, delivering to the others (not the sender) on a later
// task, as a real BroadcastChannel does.
class FakeBC {
  static all: FakeBC[] = [];
  onmessage: ((e: { data: unknown }) => void) | null = null;
  closed = false;
  constructor(public name: string) {
    FakeBC.all.push(this);
  }
  postMessage(m: unknown) {
    const data = structuredClone(m);
    for (const o of FakeBC.all) {
      if (o === this || o.closed || o.name !== this.name) continue;
      setTimeout(() => o.onmessage?.({ data }), 0);
    }
  }
  close() {
    this.closed = true;
  }
}

// The Web Locks stand-in of tests/now-playing-poll.test.ts: a queue, and steal.
type LockEntry = { cb: () => Promise<void>; resolve: () => void; reject: (e: unknown) => void };
class FakeLocks {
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
    void entry.cb().then(() => {
      if (this.holder !== h) return;
      this.holder = null;
      entry.resolve();
      const next = this.queue.shift();
      if (next) this.grant(next);
    });
  }
}

const doc = { visibilityState: "visible", addEventListener: () => {}, removeEventListener: () => {} };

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
  npCalls = [];
  respond = () => ({ body: { playing: song("A"), u: UID } });
  state.actionArgs = [];
  state.actionAnswer = [];
  FakeBC.all = [];
  vi.stubGlobal("localStorage", memoryStorage());
  vi.stubGlobal("sessionStorage", memoryStorage());
  vi.stubGlobal("document", doc);
  vi.stubGlobal("window", { addEventListener: () => {}, removeEventListener: () => {} });
  vi.stubGlobal("location", { reload: vi.fn() });
  vi.stubGlobal("requestAnimationFrame", () => 0);
  vi.stubGlobal("navigator", { locks: new FakeLocks() });
  vi.stubGlobal("BroadcastChannel", FakeBC);
  vi.stubGlobal("fetch", async (url: RequestInfo | URL) => {
    if (String(url) === "/api/build") return new Response("{}", { status: 200 });
    npCalls.push(Date.now());
    const a = respond(npCalls.length);
    return new Response(JSON.stringify(a.body ?? null), { status: a.status ?? 200 });
  });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

type Value = {
  toggle: (p?: number) => Promise<{ ok: boolean }>;
  holdDuring: <T>(w: () => Promise<T>) => Promise<T>;
};

// One tab: a fresh module instance of the provider, its effects run. main: false skips the main
// effect (election, channel, rescue), leaving a follower with no loop (lane 70160's toggle tests).
async function mount(opts: { visible?: boolean; main?: boolean } = {}) {
  const { visible = true, main = true } = opts;
  doc.visibilityState = visible ? "visible" : "hidden";
  vi.resetModules();
  const { NowPlayingProvider } = await import("@/components/now-playing-context");
  const inst: Inst = { refs: [], effects: [], shown: [] };
  state.cur = inst;
  const el = NowPlayingProvider({ children: null }) as unknown as { props: { value: Value } };
  for (const fn of inst.effects) {
    if (!main && fn.toString().includes("canCoordinate")) continue;
    fn();
  }
  await vi.advanceTimersByTimeAsync(0);
  return { value: el.props.value, inst, playingRef: inst.refs[1] };
}

describe("toggle's optimistic flip (71405-2)", () => {
  it("a playing song shows paused before the action answers", async () => {
    const { value, inst, playingRef } = await mount({ main: false });
    playingRef.current = song("A");
    const first = value.toggle();
    expect(state.actionArgs).toEqual([false]);
    expect(state.actionAnswer).toHaveLength(1); // the action is still out
    expect(lastOf(inst)).toMatchObject({ track: { id: "A" }, isPlaying: false });
    state.actionAnswer[0]();
    expect(await first).toEqual({ ok: true });
  });

  it("a second tap inside the 2 s window asks for play, not pause again", async () => {
    const { value, inst, playingRef } = await mount({ main: false });
    playingRef.current = song("A");
    const first = value.toggle();
    state.actionAnswer[0]();
    await first;
    await vi.advanceTimersByTimeAsync(500);
    const second = value.toggle();
    expect(state.actionArgs).toEqual([false, true]);
    expect(lastOf(inst)).toMatchObject({ track: { id: "A" }, isPlaying: true });
    state.actionAnswer[1]();
    await second;
  });
});

describe("two tabs on one channel (71405-3)", () => {
  // A visible leader polling, and a follower that queued for the lock while hidden and is now
  // in view (its rescue would claim the lead after 24 s without a relayed state).
  async function twoTabs() {
    const leader = await mount(); // visible: takes the lead, polls at once
    expect(npCalls).toHaveLength(1);
    const follower = await mount({ visible: false }); // queues behind the leader
    doc.visibilityState = "visible";
    return { leader, follower };
  }

  it("the leader's poll answer appears on the follower, which sends no poll of its own", async () => {
    const { leader, follower } = await twoTabs();
    respond = () => ({ body: { playing: song("B"), u: UID } });
    await vi.advanceTimersByTimeAsync(16_000); // the leader's steady 15 s poll (Phase 4a; 6 s before)
    expect(npCalls).toHaveLength(2);
    expect(idsOf(leader.inst)).toContain("B");
    expect(idsOf(follower.inst)).toContain("B");
  });

  it("a hold in the follower makes the leader skip its polls until the release", async () => {
    const { follower } = await twoTabs();
    let finish: () => void = () => {};
    const walk = follower.value.holdDuring(() => new Promise<void>((r) => (finish = r)));
    await vi.advanceTimersByTimeAsync(31_000); // two of the leader's 15 s polls fall inside (Phase 4a)
    expect(npCalls).toHaveLength(1);
    finish();
    await walk;
    await vi.advanceTimersByTimeAsync(10);
    expect(npCalls.length).toBeGreaterThan(1);
  });
});
