// Lane 71504 (findings 71356-2 and 71356-3): Home's search effect (den-home.tsx, the effect that
// sets liveKey) had two guards no test held; lane 71356's seeded mutant sample let both through
// the full suite.
//  - 71356-2 (mutant 15, `if (!q) return;` negated): a typed query neither starts the payload pair
//    (loadIndex) nor sends the server fallback (searchPlaysAction), so before the pair settles the
//    box stays on "Searching…", and clearing the box sends searchPlaysAction("").
//  - 71356-3 (mutant 27, `if (entries) return;` dropped): with the payload set built, every query
//    still sends searchPlaysAction after the 120 ms debounce, a store read whose answer the page
//    never shows (the groups memo reads `entries ?? fallbackEntries`).
//
// Harness: lane 70174's (tests/lane70174-den-home-gaps.test.ts). The repo has no DOM test
// environment, so DenHome is called as a function under a small hook-slot renderer (useState
// with live setters, useRef, useMemo, deps-aware useEffect, one slot per call in call order),
// re-rendered until no state changes, with fake timers driving the debounce. Real: den-home.tsx
// and the pure modules it imports. Stubbed: the history server actions (searchPlaysAction
// records each query), the payload pair (load() counts calls), its IndexedDB copy, the
// now-playing provider, the toast, the metrics beacon and the child components that touch the
// browser.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { copy } from "./copy-text";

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
  process.env.TZ = "America/New_York";
  return {
    slots: [] as Slot[],
    i: 0,
    effects: [] as (() => void)[],
    dirty: false,
    loads: 0,
    searches: [] as string[],
    searchRows: [] as unknown[],
    pair: null as null | { d: { onSettle: (s: unknown, h: unknown) => void } },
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
    load() {
      H.loads++;
    }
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
  // Never answers: the refresh is not under test, and an open promise keeps it out of the way.
  refreshHistoryAction: () => new Promise(() => {}),
  dayTracksAction: () => Promise.reject(new Error("store down")),
  allTimePlaysAction: () => Promise.reject(new Error("store down")),
  dailyStatsAction: () => Promise.resolve([]),
  searchPlaysAction: (q: string) => {
    H.searches.push(q);
    return Promise.resolve(H.searchRows);
  },
}));
vi.mock("@/app/(app)/home/day-cards", () => ({ DayCards: function DayCards() { return null; } }));
vi.mock("@/app/(app)/search-island", () => ({ SearchIsland: function SearchIsland() { return null; } }));
vi.mock("@/components/identity-track-menu", () => ({ IdentityTrackMenu: () => null }));

// ---- the world ----------------------------------------------------------------------------
const T0 = Date.parse("2026-12-10T17:00:00Z"); // noon Dec 10 in New York
const T = "2026-12-10";
const minute = (isoStr: string) => Date.parse(isoStr) / 60000;
const row = (id: string, name: string) => ({
  id, name, artist: "Artist", uri: `spotify:track:${id}`, album: null, albumImage: null,
  durationMs: 200_000, plays: 1, lastPlayed: "2026-12-10T15:00:00.000Z",
  firstPlayed: "2026-12-10T15:00:00.000Z", source: "Mix",
});
const STRIP = [{ day: T, plays: 1, uniqueTracks: 1, durationMs: 200_000 }];
const ALL = { plays: 1, durationMs: 200_000, since: "2026-01-01T00:00:00.000Z" };
const LIB = {
  images: [],
  albums: [],
  playlists: ["P"],
  tracks: [["Song Lib", "Artist", -1, -1, [0]]],
};
const HIST = {
  images: [],
  albums: [],
  sources: ["Mix"],
  tracks: [["Song Played", "Artist", -1, -1, 0]],
  plays: [[0, minute("2026-12-10T15:00:00Z"), 0]],
};

// ---- the renderer (lane 70174's) ----------------------------------------------------------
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
const all = (tree: unknown) => {
  const out: El[] = [];
  walk(tree, out);
  return out;
};
const named = (tree: unknown, name: string) =>
  all(tree).filter((e) => typeof e.type === "function" && (e.type as { name: string }).name === name);

let DenHome: (p: unknown) => unknown;
let props: unknown;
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
  props = { daily: STRIP, allTime: ALL, initialDay: T, initialTracks: [row("t1", "Song T")] };
  DenHome = (await import("@/app/(app)/home/den-home")).DenHome as never;
  render();
  await flush();
}
const island = () => named(tree, "SearchIsland")[0].props as { onQuery: (q: string) => void };
async function type(q: string) {
  island().onQuery(q);
  render();
  await flush();
}
const songs = () => named(tree, "SongResult").map((e) => (e.props.entry as { name: string }).name);
const searching = () => all(tree).some((e) => e.props.children === copy("HM68"));

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(T0);
  vi.resetModules();
  Object.assign(H, { slots: [], i: 0, effects: [], dirty: false, loads: 0, searches: [], searchRows: [], pair: null });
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
    addEventListener: () => {},
    removeEventListener: () => {},
  });
  vi.stubGlobal("requestAnimationFrame", (cb: () => void) => setTimeout(cb, 16));
  vi.stubGlobal("cancelAnimationFrame", (h: ReturnType<typeof setTimeout>) => clearTimeout(h));
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("71356-2: before the pair settles, a typed query starts the pair and asks the server", () => {
  it("typing \"song\" calls loadIndex at once and searchPlaysAction(\"song\") once after 120 ms, and its rows replace \"Searching…\"", async () => {
    H.searchRows = [row("f1", "Song Fallback")];
    await mount();
    const before = H.loads;
    await type("song");
    console.log(`71356-2: loads ${before} -> ${H.loads}, searches before the debounce ${JSON.stringify(H.searches)}, searching=${searching()}`);
    expect(H.loads).toBe(before + 1);
    expect(H.searches).toEqual([]);
    expect(searching()).toBe(true);
    await flush(120);
    console.log(`71356-2: after 120 ms searches ${JSON.stringify(H.searches)}, songs ${JSON.stringify(songs())}, searching=${searching()}`);
    expect(H.searches).toEqual(["song"]);
    expect(songs()).toEqual(["Song Fallback"]);
    expect(searching()).toBe(false);
  });

  it("clearing the box sends no searchPlaysAction(\"\")", async () => {
    await mount();
    await type("song");
    await flush(120);
    await type("");
    await flush(200);
    console.log(`71356-2: after clearing, searches ${JSON.stringify(H.searches)}`);
    expect(H.searches).toEqual(["song"]);
  });
});

describe("71356-3: once the payload set is built, a query is matched in the browser only", () => {
  it("settle with a built set, type \"song\", advance 200 ms: no searchPlaysAction, rows from the set", async () => {
    await mount();
    H.pair!.d.onSettle({ status: "memory", build: true, playsKnown: true, lib: LIB, hist: HIST }, HIST);
    render();
    await flush();
    await type("song");
    await flush(200);
    console.log(`71356-3: searches ${JSON.stringify(H.searches)}, songs ${JSON.stringify(songs())}`);
    expect(H.searches).toEqual([]);
    expect(songs().sort()).toEqual(["Song Lib", "Song Played"]);
  });
});
