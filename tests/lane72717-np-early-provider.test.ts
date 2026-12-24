// Lane 72717: the provider's first poll takes the document's early /api/now-playing answer (src/lib/np-early.ts,
// sent by the (app) layout's inline script) instead of fetching, once; an early request past its age limit is not
// used; the answer's progress is moved on by the time it waited; the poll after it fetches as before.
// The harness is lane 71501's (tests/lane71501-now-playing-context-optimistic.test.ts), copied whole: the provider
// called as a function, its effects run in order, fakes for fetch, Web Locks, BroadcastChannel and storage.
// Real: now-playing-context.tsx's provider, np-early.ts, now-playing-poll.ts, user-storage.ts, build-skew.ts.
// No network, no store, no Spotify.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NP_EARLY_KEY, NP_EARLY_MAX_AGE_MS } from "@/lib/np-early";
import { userStorageName } from "@/lib/user-storage";

const UID = "u72717";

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
vi.mock("@/components/user-context", () => ({ useUid: () => "u72717" }));
// The action stays out until the test answers it, so a test can look at the bar mid-flight.
vi.mock("@/app/(app)/actions", () => ({
  playerSetPlayingAction: (p: boolean) => {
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


/** The script's slot, as the inline script leaves it: sent at `at`, answered at `got` with `body`. */
function plantEarly(at: number, got: number, body: unknown) {
  (globalThis.window as unknown as Record<string, unknown>)[NP_EARLY_KEY] = {
    at,
    p: Promise.resolve({ r: new Response(JSON.stringify(body), { status: 200 }), got }),
  };
}

describe("the early answer (lane 72717)", () => {
  it("the leader's first poll shows the early answer with no fetch of its own; the next poll fetches", async () => {
    plantEarly(T0 - 300, T0 - 100, { playing: song("E"), u: UID });
    const tab = await mount();
    expect(npCalls).toHaveLength(0);
    expect(idsOf(tab.inst)).toEqual(["E"]);
    respond = () => ({ body: { playing: song("F"), u: UID } });
    await vi.advanceTimersByTimeAsync(16_000);
    expect(npCalls).toHaveLength(1);
    expect(idsOf(tab.inst)).toContain("F");
  });

  it("moves the early answer's progress on by the time it waited", async () => {
    plantEarly(T0 - 2_500, T0 - 2_000, { playing: song("E", 23_000), u: UID });
    const tab = await mount();
    expect(npCalls).toHaveLength(0);
    expect(lastOf(tab.inst)?.progressMs).toBe(25_000);
  });

  it("an early request past its age limit is not used: the poll fetches", async () => {
    plantEarly(T0 - NP_EARLY_MAX_AGE_MS - 1, T0 - NP_EARLY_MAX_AGE_MS, { playing: song("OLD"), u: UID });
    const tab = await mount();
    expect(npCalls).toHaveLength(1);
    expect(idsOf(tab.inst)).toEqual(["A"]);
  });

  it("an early answer naming another user is not shown", async () => {
    plantEarly(T0 - 300, T0 - 100, { playing: song("THEIRS"), u: "someoneelse1" });
    const tab = await mount();
    expect(idsOf(tab.inst)).not.toContain("THEIRS");
  });

  // A new tab opened within one poll period of the last answer paints the cached state and, before this lane,
  // left its first poll for the period's end; the early request then went unused.
  it("with a cached state under one poll period old, the waiting early answer is polled at once", async () => {
    localStorage.setItem(userStorageName(UID, "lb-nowplaying"), JSON.stringify({ playing: song("C"), at: T0 - 1_000 }));
    plantEarly(T0 - 300, T0 - 100, { playing: song("E"), u: UID });
    const tab = await mount();
    expect(npCalls).toHaveLength(0);
    expect(idsOf(tab.inst)).toEqual(["C", "E"]);
  });

  it("control: with that cached state and no early answer, the first poll still waits for the period", async () => {
    localStorage.setItem(userStorageName(UID, "lb-nowplaying"), JSON.stringify({ playing: song("C"), at: T0 - 1_000 }));
    const tab = await mount();
    expect(npCalls).toHaveLength(0);
    expect(idsOf(tab.inst)).toEqual(["C"]);
  });
});
