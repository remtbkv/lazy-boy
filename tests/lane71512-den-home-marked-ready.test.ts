// Lane 71512 (findings 71356-9 and 71356-10 of lane 71356's seeded mutant sample over
// den-home.tsx): two behaviors of Home that the full suite let a mutant through.
//   71356-9:  once the history payload has landed, Home marks "lb:history-ready" exactly once;
//             /usage's history column and the store migration's R3/S2 measurement read it.
//   71356-10: each frozen day (today-2 and older) fetched is added to the sessionStorage day
//             store beside the days already there, so two clicks keep two days.
//
// Lane 70174's harness (tests/lane70174-den-home-gaps.test.ts), cut to what these cases use: the
// repo has no DOM test environment, so DenHome is called as a function under a hook-slot renderer
// (useState with live setters, useRef, useMemo, deps-aware useEffect) that re-renders until no
// state changes. Real: den-home.tsx and what it imports; stubbed: the history server actions, the
// search payload pair and its IndexedDB copy, the now-playing provider, the toast, the metrics
// beacon, the child components, sessionStorage.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { userStorageName } from "@/lib/user-storage";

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
    refresh: [] as { args: unknown[]; resolve: (v: unknown) => void }[],
    dayCalls: [] as string[],
    days: new Map<string, unknown>(),
    pair: null as null | { d: { onSettle: (s: unknown, h: unknown) => void } },
    store: new Map<string, string>(),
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
  useNowPlaying: () => ({ playing: null, playingAt: () => 0 }),
}));
vi.mock("@/app/(app)/use-search-mode", () => ({ usePhone: () => false, useSearchMode: () => {} }));
vi.mock("@/lib/tab-reset", () => ({ useTabReset: () => {} }));
vi.mock("@/lib/toast", () => ({ toast: { error: () => {}, success: () => {} } }));
vi.mock("@/lib/metrics-client", () => ({ recordAppEvent: () => {}, discardMetrics: () => {} }));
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
    d: unknown;
    constructor(d: unknown) {
      this.d = d;
      H.pair = this as never;
    }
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
  dayTracksAction: (day: string) => {
    H.dayCalls.push(day);
    const v = H.days.get(day);
    return v === undefined ? Promise.reject(new Error("store down")) : Promise.resolve(v);
  },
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
const Y = "2026-12-09";
const B = "2026-12-08";
const Z = "2026-12-07";
const C = "2026-12-06";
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
const STRIP = [day(T, 10), day(Y, 20), day(B, 30), day(Z, 40), day(C, 50)];
const ALL = { plays: 150, durationMs: 9_000_000, since: "2026-01-01T00:00:00.000Z" };
const minute = (isoStr: string) => Date.parse(isoStr) / 60000;

/** A history payload (history-days.ts shape) whose newest play is on T. */
const HIST = {
  images: [],
  albums: [],
  sources: ["Mix"],
  tracks: [
    ["Song T", "Artist", -1, -1, 200_000],
    ["Song Y", "Artist", -1, -1, 200_000],
  ],
  plays: [
    [0, minute("2026-12-10T15:00:00Z"), 0],
    [1, minute("2026-12-09T15:00:00Z"), 0],
  ],
};

// ---- the renderer -------------------------------------------------------------------------
type El = { type: unknown; props: Record<string, unknown> };
function walk(node: unknown, out: El[]) {
  if (Array.isArray(node)) {
    for (const n of node) walk(n, out);
    return;
  }
  if (node && typeof node === "object" && "props" in node) {
    out.push(node as El);
    walk((node as El).props.children, out);
  }
}
const named = (tree: unknown, name: string) => {
  const all: El[] = [];
  walk(tree, all);
  return all.filter((e) => typeof e.type === "function" && (e.type as { name: string }).name === name);
};

let DenHome: (p: unknown) => unknown;
let props: { daily: unknown[]; allTime: unknown; initialDay: string; initialTracks: Row[]; tz: number };
let tree: unknown;

function render() {
  for (let n = 0; n < 50; n++) {
    H.i = 0;
    H.dirty = false;
    H.effects = [];
    tree = DenHome(props);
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
  props = { daily: STRIP, allTime: ALL, initialDay: T, initialTracks: [row("t1", "Song T")], tz: 300 };
  DenHome = (await import("@/app/(app)/home/den-home")).DenHome as never;
  render();
  await flush();
}
const cards = () => named(tree, "DayCards")[0].props as { selected: string; onSelect: (d: string) => void };
async function click(d: string) {
  cards().onSelect(d);
  render();
  await flush();
}
/** Load the history payload as the pair would (its settle step). */
async function landHistory(hist: unknown = HIST) {
  H.pair!.d.onSettle({ status: "memory", build: true, playsKnown: true, lib: null, hist }, hist);
  render();
  await flush();
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(T0);
  vi.resetModules();
  Object.assign(H, {
    slots: [], i: 0, effects: [], dirty: false, refresh: [], dayCalls: [], days: new Map(), pair: null,
    store: new Map(),
  });
  vi.stubGlobal("sessionStorage", {
    getItem: (k: string) => H.store.get(k) ?? null,
    setItem: (k: string, v: string) => void H.store.set(k, v),
    removeItem: (k: string) => void H.store.delete(k),
  });
  vi.stubGlobal("window", { matchMedia: () => ({ matches: false }) });
  vi.stubGlobal("document", {
    visibilityState: "visible",
    activeElement: null,
    addEventListener: () => {},
    removeEventListener: () => {},
  });
  vi.stubGlobal("requestAnimationFrame", (cb: () => void) => setTimeout(cb, 16));
  vi.stubGlobal("cancelAnimationFrame", (h: ReturnType<typeof setTimeout>) => clearTimeout(h));
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("71356-9: the history-ready mark (den-home.tsx markedReady)", () => {
  it("marks lb:history-ready once the payload lands, and only once", async () => {
    const mark = vi.spyOn(performance, "mark");
    const ready = () => mark.mock.calls.filter((c) => c[0] === "lb:history-ready").length;
    await mount();
    const beforePayload = ready();
    await landHistory();
    const afterFirst = ready();
    await landHistory({ ...HIST, plays: [...HIST.plays] }); // a second settle, a new payload object
    console.log(`71356-9: lb:history-ready marks before=${beforePayload} after one settle=${afterFirst} after two=${ready()}`);
    expect(beforePayload).toBe(0);
    expect(afterFirst).toBe(1);
    expect(ready()).toBe(1);
  });
});

describe("71356-10: the frozen-day store (den-home.tsx persistDay)", () => {
  it("two frozen days clicked before any settle both sit in lb-days", async () => {
    H.days.set(B, [row("b1", "Song B", 1, "2026-12-08T15:00:00.000Z")]);
    H.days.set(Z, [row("z1", "Song Z", 1, "2026-12-07T15:00:00.000Z")]);
    await mount();
    await click(B);
    await click(Z);
    const raw = H.store.get(userStorageName("ownerownerow", "lb-days"));
    const saved = raw ? (JSON.parse(raw) as { build: string; days: Record<string, Row[]> }) : null;
    const keys = saved ? Object.keys(saved.days).sort() : [];
    console.log(`71356-10: day calls ${H.dayCalls}, lb-days holds ${keys}`);
    expect(H.dayCalls).toEqual(expect.arrayContaining([B, Z]));
    expect(keys).toEqual(expect.arrayContaining([B, Z]));
    expect(saved!.days[B].map((r) => r.name)).toEqual(["Song B"]);
    expect(saved!.days[Z].map((r) => r.name)).toEqual(["Song Z"]);
  });
});
