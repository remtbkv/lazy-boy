// Lane 71612 (finding 70123-2, decided by lane 71590, DECIDED.md Q67 option (a)): a song played in
// a private session is beaconed to client_metrics ("handoff") with its meta trimmed to
// `private|run=` (handoff.ts handoffBeaconMeta), but den-home.tsx's finish() still passed vsEnd (ms
// from the predicted end to Home's verdict) as the row's `value`, against /privacy's "for a song
// played in a private session, only that it was private and how long it played". The private row
// is still written, with no value; every other handoff row keeps vsEnd.
// The harness is lane 70755's (tests/lane70755-den-home-mint-gaps.test.ts, itself lane 70174's),
// copied unchanged except: the metrics stub also records `value`, and the helpers this file never
// calls are deleted for eslint.
//
// The repo has no DOM test environment: DenHome is called as a function with React's hooks
// stubbed by a small hook-slot renderer that re-renders until no state changes.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type Slot = {
  kind: string;
  init?: unknown;
  v?: unknown;
  set?: (u: unknown) => void;
  ref?: { current: unknown };
  deps?: unknown[];
  cleanup?: void | (() => void);
};

const H = vi.hoisted(() => {
  // Day keys below are New York days; den-home buckets with the runtime's zone.
  process.env.TZ = "America/New_York";
  return {
    slots: [] as Slot[],
    i: 0,
    effects: [] as (() => void)[],
    dirty: false,
    playing: null as unknown,
    playingAt: 0,
    refresh: [] as { args: unknown[]; resolve: (v: unknown) => void }[],
    events: [] as { kind: string; meta: string; value: number | undefined; argc: number }[],
    listeners: new Map<string, (() => void)[]>(),
  };
});

vi.mock("react", async (orig) => {
  const real = await orig<typeof import("react")>();
  const same = (a?: unknown[], b?: unknown[]) =>
    !!a && !!b && a.length === b.length && a.every((x, k) => Object.is(x, b[k]));
  return {
    ...real,
    useState: (init: unknown) => {
      const k = H.i++;
      if (!H.slots[k]) {
        const v = typeof init === "function" ? (init as () => unknown)() : init;
        const s: Slot = { kind: "state", init: v, v };
        s.set = (u: unknown) => {
          const nv = typeof u === "function" ? (u as (p: unknown) => unknown)(s.v) : u;
          if (!Object.is(nv, s.v)) {
            s.v = nv;
            H.dirty = true;
          }
        };
        H.slots[k] = s;
      }
      return [H.slots[k].v, H.slots[k].set];
    },
    useRef: (init: unknown) => {
      const k = H.i++;
      H.slots[k] ??= { kind: "ref", ref: { current: init } };
      return H.slots[k].ref;
    },
    useMemo: (fn: () => unknown, deps: unknown[]) => {
      const k = H.i++;
      const s = H.slots[k];
      if (s && same(s.deps, deps)) return s.v;
      const v = fn();
      H.slots[k] = { kind: "memo", v, deps };
      return v;
    },
    useEffect: (fn: () => void | (() => void), deps?: unknown[]) => {
      const k = H.i++;
      const s = H.slots[k];
      if (s && deps && same(s.deps, deps)) return;
      H.slots[k] = { kind: "effect", deps, cleanup: s?.cleanup };
      H.effects.push(() => {
        const slot = H.slots[k];
        if (typeof slot.cleanup === "function") slot.cleanup();
        slot.cleanup = fn();
      });
    },
  };
});

vi.mock("@/components/user-context", () => ({ useUid: () => "ownerownerow" }));
vi.mock("@/components/now-playing-context", () => ({
  useNowPlaying: () => ({ playing: H.playing, playingAt: () => H.playingAt }),
}));
vi.mock("@/app/(app)/use-search-mode", () => ({ usePhone: () => false, useSearchMode: () => {} }));
vi.mock("@/lib/tab-reset", () => ({ useTabReset: () => {} }));
vi.mock("@/lib/toast", () => ({ toast: { error: () => {}, success: () => {} } }));
vi.mock("@/lib/metrics-client", () => ({
  recordAppEvent: (...a: unknown[]) =>
    void H.events.push({ kind: a[0] as string, meta: a[1] as string, value: a[2] as number | undefined, argc: a.length }),
  discardMetrics: () => {},
}));
vi.mock("@/lib/search-perf", () => ({ searchPerfEnabled: () => false, startSearchProbe: () => () => {} }));
vi.mock("@/lib/search-cache", () => ({
  idbKV: () => ({}),
  // Land 71758: lane 71793 C4's set record (none stored here) and its write.
  readStoredCopy: async () => null,
  writeStored: async () => {},
  slotFor: () => "slot",
  historyOk: () => true,
  libraryOk: () => true,
  PayloadCopy: class {
    read = async () => null;
    fetch = () => new Promise(() => {});
  },
}));
vi.mock("@/lib/search-pair", () => ({
  SearchPair: class {
    load() {}
    async held() {
      return null;
    }
    async patchHistory() {
      return null;
    }
    refetchHistory() {}
  },
}));
vi.mock("@/app/(app)/history-actions", () => ({
  refreshHistoryAction: (...args: unknown[]) =>
    new Promise((resolve) => void H.refresh.push({ args, resolve })),
  dayTracksAction: () => Promise.reject(new Error("store down")),
  allTimePlaysAction: () => Promise.reject(new Error("store down")),
  dailyStatsAction: () => Promise.resolve([]),
  searchPlaysAction: () => Promise.resolve([]),
}));
vi.mock("@/app/(app)/home/day-cards", () => ({ DayCards: function DayCards() { return null; } }));
vi.mock("@/app/(app)/search-island", () => ({ SearchIsland: function SearchIsland() { return null; } }));
vi.mock("@/components/identity-track-menu", () => ({ IdentityTrackMenu: () => null }));

// ---- the world ----------------------------------------------------------------------------
const T0 = Date.parse("2026-12-10T17:00:00Z"); // noon Dec 10 in New York
const T = "2026-12-10";
const S = 1000;

type Row = {
  id: string; name: string; artist: string; uri: string; album: string | null; albumImage: string | null;
  durationMs: number | null; plays: number; lastPlayed: string; firstPlayed: string; source: string | null;
};
const row = (id: string, name: string, plays = 1, at = "2026-12-10T15:00:00.000Z"): Row => ({
  id, name, artist: "Artist", uri: `spotify:track:${id}`, album: null, albumImage: null,
  durationMs: 200 * S, plays, lastPlayed: at, firstPlayed: at, source: "Mix",
});
const day = (d: string, plays: number, durationMs = 1_800_000) => ({ day: d, plays, uniqueTracks: plays, durationMs });
const STRIP = [day(T, 10), day("2026-12-09", 20), day("2026-12-08", 30)];
const ALL = { plays: 150, durationMs: 9_000_000, since: "2026-01-01T00:00:00.000Z" };

const answer = (id: string, title: string, progressMs: number, privateSession = false) => ({
  track: { id, title, artist: "Artist", album: null, albumImage: null },
  isPlaying: true,
  progressMs,
  durationMs: 200 * S,
  context: { name: "Mix" },
  ...(privateSession ? { privateSession: true } : {}),
});

// ---- the renderer -------------------------------------------------------------------------
let DenHome: (p: unknown) => unknown;
let props: { daily: unknown[]; allTime: unknown; initialDay: string; initialTracks: Row[] };

function render() {
  for (let n = 0; n < 50; n++) {
    H.i = 0;
    H.dirty = false;
    H.effects = [];
    DenHome(props);
    const effs = H.effects;
    H.effects = [];
    for (const e of effs) e();
    if (!H.dirty) return;
  }
  throw new Error("render loop");
}
async function flush(ms = 0) {
  for (let k = 0; k < 5; k++) await vi.advanceTimersByTimeAsync(k === 0 ? ms : 0);
  render();
}
async function mount() {
  props = { daily: STRIP, allTime: ALL, initialDay: T, initialTracks: [row("t1", "Song T")] };
  DenHome = (await import("@/app/(app)/home/den-home")).DenHome as never;
  render();
  await flush();
}
/** Answers on the bar at the given offsets from T0 (ms), each received and rendered at its time. */
async function bar(steps: [number, unknown][]) {
  for (const [dt, a] of steps) {
    vi.setSystemTime(T0 + dt);
    H.playingAt = T0 + dt;
    H.playing = a;
    render();
  }
  await flush();
}
const handoffs = () => H.events.filter((e) => e.kind === "handoff");

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(T0);
  vi.resetModules();
  Object.assign(H, {
    slots: [], i: 0, effects: [], dirty: false, playing: null, playingAt: T0, refresh: [], events: [],
    listeners: new Map(),
  });
  const store = new Map<string, string>();
  vi.stubGlobal("sessionStorage", {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => void store.set(k, v),
    removeItem: (k: string) => void store.delete(k),
  });
  vi.stubGlobal("window", { matchMedia: () => ({ matches: false }) });
  vi.stubGlobal("document", {
    visibilityState: "visible",
    activeElement: null,
    addEventListener: (t: string, fn: () => void) => H.listeners.set(t, [...(H.listeners.get(t) ?? []), fn]),
    removeEventListener: (t: string, fn: () => void) =>
      H.listeners.set(t, (H.listeners.get(t) ?? []).filter((f) => f !== fn)),
  });
  vi.stubGlobal("requestAnimationFrame", (cb: () => void) => setTimeout(cb, 16));
  vi.stubGlobal("cancelAnimationFrame", (h: ReturnType<typeof setTimeout>) => clearTimeout(h));
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

// Song A (200 s) starts at T0, is seen at 150 s with 50 s left (predicted end T0 + 200 s), and
// Song B is first seen at T0 + 205 s: Home's verdict comes 5 s after the predicted end, vsEnd 5000.
// 120 s: on a loaded Mac a case can run past vitest's 15 s (lane 70691's note).
describe("70123-2: a private-session handoff row carries no value (den-home.tsx finish)", { timeout: 120_000 }, () => {
  it("control: a normal song's handoff row keeps vsEnd as its value", async () => {
    H.playing = answer("a1", "Song A", 0);
    await mount();
    await bar([[150 * S, answer("a1", "Song A", 150 * S)], [205 * S, answer("b1", "Song B", 0)]]);
    console.log(`control: ${JSON.stringify(handoffs())}`);
    expect(handoffs()).toHaveLength(1);
    expect(handoffs()[0].meta.split("|")[0]).toBe("commit");
    expect(handoffs()[0].meta).toContain("|end=5.0s");
    expect(handoffs()[0].value).toBe(5000);
  });

  it("70123-2: a private-session song's handoff row is written with its trimmed meta and no value", async () => {
    H.playing = answer("a1", "Song A", 0, true);
    await mount();
    await bar([[150 * S, answer("a1", "Song A", 150 * S, true)], [205 * S, answer("b1", "Song B", 0)]]);
    console.log(`70123-2: ${JSON.stringify(handoffs())}`);
    expect(handoffs()).toHaveLength(1);
    expect(handoffs()[0].meta).toBe("private|run=200.0s");
    expect(handoffs()[0].value).toBeUndefined();
  });
});
