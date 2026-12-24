// Lane 72727, review of lane 72717's early now-playing answer (f384623e, 29ef0756):
// - the early answer's content can be up to 5 s old, but it was stamped Date.now() into lastAppliedAt and broadcast,
//   and pollOnce did not compare it with lastAppliedAt: a new tab holding a newer song B (relayed, or seeded from the
//   shared cache) showed the older song A once it led, and every tab took A. It is now stamped with its request's
//   send time and applied only after the state the tab holds, as a relayed state is (applyShared); its broadcast
//   carries that stamp and its progress as of then (earlyAsSent).
// - a fresh poll skipped takeEarlyNowPlaying, so a later non-fresh poll inside the age limit took the answer from
//   before the action; a fresh poll now takes and drops it.
// The harness is lane 72717's (tests/lane72717-np-early-provider.test.ts), copied whole; mount also hands back the
// effects' cleanups, so a test can close a tab.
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
  const cleanups: (() => void)[] = [];
  for (const fn of inst.effects) {
    if (!main && fn.toString().includes("canCoordinate")) continue;
    const c = fn();
    if (typeof c === "function") cleanups.push(c);
  }
  await vi.advanceTimersByTimeAsync(0);
  return { value: el.props.value, inst, playingRef: inst.refs[1], cleanups };
}


/** The script's slot, as the inline script leaves it: sent at `at`, answered at `got` with `body`. */
function plantEarly(at: number, got: number, body: unknown) {
  (globalThis.window as unknown as Record<string, unknown>)[NP_EARLY_KEY] = {
    at,
    p: Promise.resolve({ r: new Response(JSON.stringify(body), { status: 200 }), got }),
  };
}

type Msg = { type: string; playing?: Song | null; at?: number };
/** Every message the tab under test posts on the shared channel, as another tab hears it. */
function listen(): Msg[] {
  const got: Msg[] = [];
  const other = new FakeBC(userStorageName(UID, "lb-nowplaying"));
  other.onmessage = (e) => got.push(e.data as Msg);
  return got;
}
const states = (msgs: Msg[]) => msgs.filter((m) => m.type === "state");

describe("the early answer is ordered by its send time (lane 72727)", () => {
  it("a tab holding a newer song does not show the early answer's older one, nor relay it", async () => {
    // B was applied by another tab at T0 - 1 000, after the early request for A left at T0 - 3 000.
    localStorage.setItem(userStorageName(UID, "lb-nowplaying"), JSON.stringify({ playing: song("B"), at: T0 - 1_000 }));
    plantEarly(T0 - 3_000, T0 - 2_800, { playing: song("A"), u: UID });
    const heard = listen();
    const tab = await mount();
    expect(npCalls).toHaveLength(0); // the early answer was taken, not fetched around
    expect(idsOf(tab.inst)).toEqual(["B"]);
    expect(states(heard).map((m) => m.playing?.track.id)).not.toContain("A");
    // The next poll fetches live, as before.
    respond = () => ({ body: { playing: song("B"), u: UID } });
    await vi.advanceTimersByTimeAsync(16_000);
    expect(npCalls.length).toBeGreaterThan(0);
    expect(idsOf(tab.inst)).not.toContain("A");
  });

  it("an early answer taken is stamped and relayed with its send time, its progress as of then", async () => {
    plantEarly(T0 - 2_500, T0 - 2_000, { playing: song("E", 23_000), u: UID });
    const heard = listen();
    const tab = await mount();
    expect(idsOf(tab.inst)).toEqual(["E"]);
    expect(lastOf(tab.inst)?.progressMs).toBe(25_000); // shown moved on by the wait, as before
    const e = states(heard).find((m) => m.playing?.track.id === "E")!;
    expect(e.at).toBe(T0 - 2_500);
    // A tab aging it from that stamp (applyShared) shows the same position: 22 500 + (T0 - (T0 - 2 500)).
    expect(e.playing!.progressMs).toBe(22_500);
    const cached = JSON.parse(localStorage.getItem(userStorageName(UID, "lb-nowplaying"))!) as { at: number };
    expect(cached.at).toBe(T0 - 2_500);
  });

  // The review's case: a new tab is sent song B by the leader, then takes the lead holding an early answer, song A,
  // whose request left before B was applied.
  it("a new tab sent a newer song by the leader keeps it when it takes the lead with an older early answer", async () => {
    respond = () => ({ body: { playing: song("B"), u: UID } });
    const leader = await mount();
    expect(idsOf(leader.inst)).toEqual(["B"]);
    const calls = npCalls.length;
    plantEarly(T0 - 3_000, T0 - 2_800, { playing: song("A"), u: UID });
    const heard = listen();
    const tab = await mount({ visible: false }); // queued for the lock; its request is answered with B
    expect(idsOf(tab.inst)).toEqual(["B"]);
    doc.visibilityState = "visible";
    for (const c of leader.cleanups) c(); // the leader closes: the new tab takes the lead and polls at once
    await vi.advanceTimersByTimeAsync(0);
    expect(npCalls).toHaveLength(calls); // it took the early answer
    expect(idsOf(tab.inst)).toEqual(["B"]);
    expect(states(heard).map((m) => m.playing?.track.id)).not.toContain("A");
  });
});

describe("a fresh poll drops the early answer (lane 72727)", () => {
  it("after a fresh poll, the next poll inside the age limit fetches instead of taking the pre-action answer", async () => {
    plantEarly(T0 - 300, T0 - 100, { playing: song("PRE"), u: UID });
    const tab = await mount({ main: false });
    const v = tab.value as unknown as { playOptimistic: (t: Song["track"], d?: number) => void; refresh: () => void };
    v.playOptimistic(song("X").track, 162_106);
    respond = () => ({ body: { playing: song("X"), u: UID } });
    await vi.advanceTimersByTimeAsync(2_100); // past the action's 2 s suppression: the next poll is fresh
    v.refresh();
    await vi.advanceTimersByTimeAsync(0);
    expect(npCalls).toHaveLength(1);
    expect((globalThis.window as unknown as Record<string, unknown>)[NP_EARLY_KEY]).toBeUndefined();
    v.refresh(); // T0 + 2 100: the early request is 2.4 s old, inside its limit
    await vi.advanceTimersByTimeAsync(0);
    expect(npCalls).toHaveLength(2);
    expect(idsOf(tab.inst)).not.toContain("PRE");
  });
});
