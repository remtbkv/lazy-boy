// Lane 70160, hand mutants over src/components/now-playing-context.tsx. The provider's tests so far
// (lanes 7942, 7952) call it as a function with useEffect stubbed to a no-op, so its main effect
// (the leader election, the cache seed, the BroadcastChannel handlers, the follower rescue) and
// the poll answers' guards never ran under a test, and one-line mutants there survived the suite.
// This harness runs the effects too: the provider is called as a function, its effects are run in
// order after the call, and setPlaying writes playingRef as React's [playing] effect would.
// Real: now-playing-context.tsx's provider, now-playing-poll.ts (PollLoop, leaderElection,
// screenAnswer, agePlaying, suppress), user-storage.ts, build-skew.ts, home-recovery.ts.
// Stubbed: React's hooks, the uid, the play/pause server action, fetch (/api/now-playing answers
// when and how each test says; /api/build answers {}), localStorage, document, window, location,
// requestAnimationFrame, BroadcastChannel and navigator.locks (the Web Locks fake from
// tests/now-playing-poll.test.ts). No network, no store, no Spotify.
// Landed by lane 70283 (finding 70160-2).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const UID = "u70160";

const state = vi.hoisted(() => ({
  refs: [] as { current: unknown }[],
  effects: [] as (() => void | (() => void))[],
  shown: [] as unknown[],
  actionArgs: [] as boolean[],
  actionOk: true,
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
    // setPlaying: record what the bar would show and keep playingRef current, as the
    // provider's [playing] effect does after a render.
    useState: (v: unknown) => [
      v,
      (x: unknown) => {
        state.shown.push(x);
        state.refs[1].current = x;
      },
    ],
    useCallback: (fn: unknown) => fn,
  };
});
vi.mock("@/components/user-context", () => ({ useUid: () => "u70160" }));
vi.mock("@/app/(app)/actions", () => ({
  playerSetPlayingAction: async (_uid: string, p: boolean) => {
    state.actionArgs.push(p);
    return state.actionOk ? { ok: true } : { ok: false, error: "Spotify said no" };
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
const shownIds = () => state.shown.map((s) => (s as Song | null)?.track.id ?? null);
const lastShown = () => state.shown[state.shown.length - 1] as Song | null | undefined;

// /api/now-playing: `respond` decides each answer. "hold" keeps the request out until the test
// releases it (release[i] answers the i-th held request with the body given).
type Answer = { status?: number; body?: unknown; headers?: Record<string, string> } | "hold";
let respond: (n: number) => Answer;
let npCalls: number[] = [];
let held: ((a: { status?: number; body?: unknown }) => void)[] = [];
const npResponse = (a: { status?: number; body?: unknown; headers?: Record<string, string> }) =>
  new Response(JSON.stringify(a.body ?? null), { status: a.status ?? 200, headers: a.headers });

class FakeBC {
  static last: FakeBC | null = null;
  posted: { type: string; at?: number }[] = [];
  onmessage: ((e: { data: unknown }) => void) | null = null;
  constructor(public name: string) {
    FakeBC.last = this;
  }
  postMessage(m: { type: string; at?: number }) {
    this.posted.push(m);
  }
  close() {}
  deliver(data: unknown) {
    this.onmessage?.({ data });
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
const reload = vi.fn();
let locks: FakeLocks;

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
  held = [];
  respond = () => ({ body: { playing: song("A"), u: UID } });
  state.actionArgs = [];
  state.actionOk = true;
  reload.mockReset();
  locks = new FakeLocks();
  vi.stubGlobal("localStorage", memoryStorage());
  vi.stubGlobal("sessionStorage", memoryStorage());
  vi.stubGlobal("document", doc);
  vi.stubGlobal("window", { addEventListener: () => {}, removeEventListener: () => {} });
  vi.stubGlobal("location", { reload });
  vi.stubGlobal("requestAnimationFrame", () => 0);
  vi.stubGlobal("navigator", { locks });
  vi.stubGlobal("fetch", async (url: RequestInfo | URL) => {
    if (String(url) === "/api/build") return new Response("{}", { status: 200 });
    npCalls.push(Date.now());
    const a = respond(npCalls.length);
    if (a !== "hold") return npResponse(a);
    return new Promise<Response>((res) => held.push((b) => res(npResponse(b))));
  });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

type Value = {
  refresh: () => void;
  playingAt: () => number;
  toggle: (p?: number) => Promise<{ ok: boolean }>;
  playOptimistic: (t: Song["track"], d?: number) => void;
  holdDuring: <T>(w: () => Promise<T>) => Promise<T>;
};

// coordinate: BroadcastChannel + Web Locks present (else the per-tab fallback, its own leader).
// main: run the provider's main effect (election, channel, rescue); without it the provider is
// a follower with no loop, whose refresh() is one direct poll (lanes 7942, 7952).
async function mount(opts: { visible?: boolean; coordinate?: boolean; main?: boolean } = {}) {
  const { visible = true, coordinate = true, main = true } = opts;
  doc.visibilityState = visible ? "visible" : "hidden";
  vi.stubGlobal("BroadcastChannel", coordinate ? FakeBC : undefined);
  FakeBC.last = null;
  vi.resetModules();
  const { NowPlayingProvider } = await import("@/components/now-playing-context");
  state.refs = [];
  state.effects = [];
  state.shown = [];
  const el = NowPlayingProvider({ children: null }) as unknown as { props: { value: Value } };
  for (const fn of state.effects) {
    if (!main && fn.toString().includes("canCoordinate")) continue;
    fn();
  }
  await vi.advanceTimersByTimeAsync(0);
  return { value: el.props.value, playingRef: state.refs[1], bc: FakeBC.last as FakeBC | null };
}
const lockName = `lb-nowplaying-leader@${UID}`;

describe("pollOnce's guards on an answer (main effect not run: a follower's direct poll)", () => {
  it("a slower, older answer landing after a newer one is not shown (refreshSeq)", async () => {
    respond = () => "hold";
    const { value } = await mount({ main: false });
    value.refresh(); // asks first
    value.refresh(); // asks second
    await vi.advanceTimersByTimeAsync(0);
    expect(held).toHaveLength(2);
    held[1]({ body: { playing: song("B"), u: UID } }); // the newer answer lands first
    await vi.advanceTimersByTimeAsync(0);
    held[0]({ body: { playing: song("A"), u: UID } }); // the older one lands last
    await vi.advanceTimersByTimeAsync(0);
    expect(shownIds()).toEqual(["B"]);
  });

  it("an answer landing inside an in-app play's 2 s window does not clobber the optimistic song", async () => {
    respond = () => "hold";
    const { value } = await mount({ main: false });
    value.refresh(); // a poll is out with the old song
    await vi.advanceTimersByTimeAsync(0);
    value.playOptimistic(song("B").track, 200_000);
    await vi.advanceTimersByTimeAsync(300);
    held[0]({ body: { playing: song("A"), u: UID } });
    await vi.advanceTimersByTimeAsync(0);
    expect(shownIds()).toEqual(["B"]);
  });

  it("a poll asked inside that window is not sent", async () => {
    const { value } = await mount({ main: false });
    value.playOptimistic(song("B").track, 200_000);
    value.refresh();
    await vi.advanceTimersByTimeAsync(0);
    expect(npCalls).toHaveLength(0);
  });

  it("a lone empty answer while a song is shown is held, not shown (Home would finish the song)", async () => {
    respond = () => ({ body: { playing: null, u: UID } });
    const { value, playingRef } = await mount({ main: false });
    playingRef.current = song("A");
    value.refresh();
    await vi.advanceTimersByTimeAsync(0);
    expect(npCalls).toHaveLength(1);
    expect(state.shown).toEqual([]);
  });

  it("a flip back to the song that just ended is ignored", async () => {
    const answers = [song("B", 1_000, 200_000), song("A", 199_500, 200_000)];
    respond = (n) => ({ body: { playing: answers[n - 1], u: UID } });
    const { value, playingRef } = await mount({ main: false });
    playingRef.current = song("A", 199_000, 200_000);
    value.refresh();
    await vi.advanceTimersByTimeAsync(1000);
    value.refresh();
    await vi.advanceTimersByTimeAsync(0);
    expect(npCalls).toHaveLength(2);
    expect(shownIds()).toEqual(["B"]);
  });

  it("an applied answer moves playingAt() to its receipt (Home's handoff bound)", async () => {
    const { value } = await mount({ main: false });
    await vi.advanceTimersByTimeAsync(5000);
    value.refresh();
    await vi.advanceTimersByTimeAsync(0);
    expect(shownIds()).toEqual(["A"]);
    expect(value.playingAt()).toBe(T0 + 5000);
  });

  it("an answer naming another user is neither shown nor relayed, and the page reloads", async () => {
    respond = () => ({ body: { playing: song("theirs"), u: "someone-else" } });
    const { bc } = await mount(); // visible: takes the lead and polls at once
    expect(npCalls).toHaveLength(1);
    expect(reload).toHaveBeenCalledTimes(1);
    expect(state.shown).toEqual([]);
    expect(bc!.posted.filter((m) => m.type === "state")).toEqual([]);
  });
});

describe("the leader's schedule through the provider", () => {
  it("a 429 with Retry-After: 30 waits 30 s before the next request", async () => {
    respond = () => ({ status: 429, headers: { "Retry-After": "30" } });
    await mount({ coordinate: false }); // the per-tab fallback: its own leader, polls at once
    expect(npCalls).toEqual([T0]);
    await vi.advanceTimersByTimeAsync(29_000);
    expect(npCalls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(npCalls).toEqual([T0, T0 + 30_000]);
  });

  it("the end of a Save Queue hold polls at once", async () => {
    const { value } = await mount({ coordinate: false });
    expect(npCalls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1000);
    await value.holdDuring(async () => "walked");
    await vi.advanceTimersByTimeAsync(10);
    expect(npCalls).toEqual([T0, T0 + 1000]);
  });

  it("another tab's hold release makes the leader poll at once", async () => {
    const { bc } = await mount();
    expect(npCalls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1000);
    bc!.deliver({ type: "hold", until: Date.now() + 180_000 });
    await vi.advanceTimersByTimeAsync(1000);
    bc!.deliver({ type: "hold", until: 0 });
    await vi.advanceTimersByTimeAsync(10);
    expect(npCalls).toEqual([T0, T0 + 2000]);
  });

  it("a hidden tab inheriting the lead with nothing applied yet polls at once", async () => {
    let releaseOther: () => void = () => {};
    locks.request(lockName, {}, () => new Promise<void>((r) => (releaseOther = r))).catch(() => {});
    await mount({ visible: false }); // queues behind the other tab
    expect(npCalls).toHaveLength(0);
    releaseOther(); // the other tab closes
    await vi.advanceTimersByTimeAsync(10);
    expect(npCalls).toHaveLength(1);
  });

  it("a visible follower starved of states takes the lead within ~90 s (the rescue: checked every 2 x STEADY_MS, claims past 4 x, 15 s from Phase 4a)", async () => {
    await mount(); // visible: leads, polls once
    expect(npCalls).toHaveLength(1);
    respond = () => "hold"; // nothing more lands
    // A window in front takes the lock, then goes behind another app (its tab stays "visible").
    locks.request(lockName, { steal: true }, () => new Promise<void>(() => {})).catch(() => {}); // stolen back
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(100_000);
    expect(npCalls.length).toBeGreaterThanOrEqual(2);
  });

  it("a newcomer's request to a leader holding a state over 30 s old gets a poll, not that state", async () => {
    const { bc } = await mount({ visible: false }); // hidden leader: polls only at the song's end
    expect(npCalls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(40_000);
    const before = bc!.posted.length;
    bc!.deliver({ type: "request" });
    await vi.advanceTimersByTimeAsync(10);
    const stale = bc!.posted.slice(before).filter((m) => m.type === "state" && Date.now() - (m.at ?? 0) > 30_000);
    expect(stale).toEqual([]);
    expect(npCalls).toHaveLength(2);
  });
});

describe("states relayed by another tab (bc.onmessage → applyShared)", () => {
  async function follower() {
    respond = () => "hold"; // this tab's own poll never lands
    return mount();
  }

  it("control: a fresh relayed state is shown", async () => {
    const { bc } = await follower();
    bc!.deliver({ type: "state", playing: song("A"), at: Date.now() - 1000 });
    expect(shownIds()).toEqual(["A"]);
  });

  it("a relayed state over 30 s old is not shown (the phantom-play vector, audit T1.1)", async () => {
    const { bc } = await follower();
    bc!.deliver({ type: "state", playing: song("A"), at: Date.now() - 31_000 });
    expect(state.shown).toEqual([]);
  });

  it("a relayed state inside this tab's optimistic window is not shown", async () => {
    const { bc, value } = await follower();
    value.playOptimistic(song("B").track, 200_000);
    await vi.advanceTimersByTimeAsync(100);
    bc!.deliver({ type: "state", playing: song("A"), at: Date.now() });
    expect(shownIds()).toEqual(["B"]);
  });

  it("a relayed state older than the one shown is not shown", async () => {
    const { bc } = await follower();
    bc!.deliver({ type: "state", playing: song("A"), at: Date.now() });
    bc!.deliver({ type: "state", playing: song("B"), at: Date.now() - 500 });
    expect(shownIds()).toEqual(["A"]);
  });

  it("a relayed state's progress is moved on by its age", async () => {
    const { bc } = await follower();
    bc!.deliver({ type: "state", playing: song("A", 20_000), at: Date.now() - 10_000 });
    expect(lastShown()?.progressMs).toBe(30_000);
  });

  it("a relayed optimistic action older than the state shown is not shown", async () => {
    const { bc } = await follower();
    bc!.deliver({ type: "state", playing: song("A"), at: Date.now() });
    bc!.deliver({ type: "optimistic", playing: song("B"), until: Date.now() + 2000, at: Date.now() - 500 });
    expect(shownIds()).toEqual(["A"]);
  });
});

describe("toggle", () => {
  it("asks the action for the opposite of what is shown", async () => {
    const { value, playingRef } = await mount({ main: false });
    playingRef.current = song("A");
    await value.toggle();
    expect(state.actionArgs).toEqual([false]);
  });

  it("a failed toggle polls the real state at once, inside its own 2 s window", async () => {
    state.actionOk = false;
    const { value, playingRef } = await mount({ main: false });
    playingRef.current = song("A");
    const r = await value.toggle();
    await vi.advanceTimersByTimeAsync(0);
    expect(r.ok).toBe(false);
    expect(npCalls).toHaveLength(1);
  });
});
