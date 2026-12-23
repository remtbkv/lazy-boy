// Lane 71788, finding 71783-F5: on a phone, a failed All time read on entering search scoped the search to one day.
// Search mode flips the strip to All time through select("all") (it is the search's scope: a search is global by
// default); on this line All time is never answered from memory, so that is a read, and a failed read put the
// selection back on the day on screen with "Couldn't load that day". The search's day scope is the selection, so
// every query was then answered for that day only ("No songs match … that day." for a song played yesterday). The fix:
// a failed All time read made in search mode keeps All time selected; the toast stays.
//
// Harness: tests/lane71788-f3-failed-history-refetch.test.ts's (lane 70174's hook-slot renderer, segments on the
// page), with usePhone() true and allTimePlaysAction rejecting.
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
  process.env.TZ = "America/New_York";
  return {
    slots: [] as Slot[],
    i: 0,
    effects: [] as (() => void)[],
    dirty: false,
    segFetches: 0,
    segAnswers: [] as unknown[],
    manifest: "" as string,
    libBody: null as unknown,
    refreshes: [] as unknown[][],
    answer: (() => null) as () => unknown,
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
  useNowPlaying: () => ({ playing: null, playingAt: () => 0 }),
}));
vi.mock("@/app/(app)/use-search-mode", () => ({ usePhone: () => true, useSearchMode: () => {} }));
vi.mock("@/lib/tab-reset", () => ({ useTabReset: () => {} }));
vi.mock("@/lib/toast", () => ({ toast: { error: () => {}, success: () => {} } }));
vi.mock("@/lib/metrics-client", () => ({ recordAppEvent: () => {}, discardMetrics: () => {} }));
vi.mock("@/lib/search-perf", () => ({ searchPerfEnabled: () => false, startSearchProbe: () => () => {} }));
vi.mock("@/lib/search-cache", () => ({
  idbKV: () => ({}),
  // Land 71758: lane 71793 C4's set record (none stored here) and its write.
  readStoredCopy: async () => null,
  slotFor: () => "slot",
  historyOk: () => true,
  libraryOk: () => true,
  readStored: async () => null,
  writeStored: async () => {},
  // Land 71758: converge's den-home reads each copy through PayloadCopy.
  PayloadCopy: class {
    read = async () => null;
    fetch = () => Promise.resolve(H.libBody);
  },
}));
// Land 71758: the real SearchPair runs the pair, as the port line's den-home ran it inline.
vi.mock("@/lib/search-pair", async (orig) => ({
  ...(await orig<typeof import("@/lib/search-pair")>()),
  SegmentHistory: class {
    constructor(d: { manifest: unknown }) {
      H.manifest = JSON.stringify(d.manifest);
    }
    setManifest(m: unknown) {
      const moved = JSON.stringify(m) !== H.manifest;
      H.manifest = JSON.stringify(m);
      return moved;
    }
    async read() {
      return null;
    }
    fetch() {
      H.segFetches++;
      return Promise.resolve(H.segAnswers.shift() ?? null);
    }
  },
}));
vi.mock("@/app/(app)/history-actions", () => ({
  refreshHistoryAction: (...args: unknown[]) => {
    H.refreshes.push(args);
    return Promise.resolve(H.answer());
  },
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
const minute = (isoStr: string) => Date.parse(isoStr) / 60000;
const row = (id: string, name: string) => ({
  id, name, artist: "Artist", uri: `spotify:track:${id}`, album: null, albumImage: null,
  durationMs: 200_000, plays: 1, lastPlayed: "2026-12-10T15:00:00.000Z",
  firstPlayed: "2026-12-10T15:00:00.000Z", source: "Mix",
});
const STRIP = [{ day: T, plays: 1, uniqueTracks: 1, durationMs: 200_000 }];
const ALL = { plays: 1, durationMs: 200_000, since: "2026-01-01T00:00:00.000Z" };
const MANIFEST = { epoch: "0", segments: [["2026-12", 3, 1], ["2026-11", 2, 4]] };
const LIB = { images: [], albums: [], playlists: ["P"], tracks: [["Song Played", "Artist", -1, -1, [0]]] };
const HEAD = minute("2026-12-10T15:00:00Z");
const answer = (extra: Record<string, unknown> = {}) => ({
  ok: true, added: 0, daily: STRIP, allTime: ALL, day: null, tracks: null, newPlays: null, ...extra,
});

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
  props = { daily: STRIP, allTime: ALL, initialDay: T, initialTracks: [row("t1", "Song Played")], manifest: MANIFEST };
  DenHome = (await import("@/app/(app)/home/den-home")).DenHome as never;
  render();
  await flush();
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(T0);
  vi.resetModules();
  Object.assign(H, {
    slots: [], i: 0, effects: [], dirty: false, refreshes: [], answer: () => answer(), segFetches: 0,
    segAnswers: [], manifest: "", libBody: LIB, listeners: new Map(),
  });
  vi.stubGlobal("fetch", async (url: string) => {
    const body = url.includes("/api/search/library") ? H.libBody : null;
    return {
      ok: body !== null,
      status: body !== null ? 200 : 500,
      headers: { get: () => null },
      text: async () => JSON.stringify({ ...(body as object), u: "ownerownerow" }),
    };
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
    addEventListener: (type: string, f: () => void) => {
      H.listeners.set(type, [...(H.listeners.get(type) ?? []), f]);
    },
    removeEventListener: (type: string, f: () => void) => {
      H.listeners.set(type, (H.listeners.get(type) ?? []).filter((g) => g !== f));
    },
  });
  vi.stubGlobal("requestAnimationFrame", (cb: () => void) => setTimeout(cb, 16));
  vi.stubGlobal("cancelAnimationFrame", (h: ReturnType<typeof setTimeout>) => clearTimeout(h));
  vi.stubGlobal("IntersectionObserver", class { observe() {} disconnect() {} });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const island = () =>
  named(tree, "SearchIsland")[0].props as { onQuery: (q: string) => void; onFocusChange: (f: boolean) => void };
async function type(q: string) {
  island().onQuery(q);
  render();
  await flush(200);
}
const results = () =>
  named(tree, "SongResult").map((e) => {
    const p = e.props as { entry: { name: string; plays: unknown[] } };
    return { name: p.entry.name, plays: p.entry.plays.length };
  });
const selected = () => (named(tree, "DayCards")[0].props as { selected: string }).selected;
/** The history in memory: "Song Played" today at 15:00 and "Song Yesterday" at 20:00 the day before. */
const TWO_DAYS = {
  images: [], albums: [], sources: ["Mix"],
  tracks: [["Song Played", "Artist", -1, -1, 200_000], ["Song Yesterday", "Artist", -1, -1, 200_000]],
  plays: [[0, HEAD, 0], [1, minute("2026-12-09T20:00:00Z"), 0]],
};

describe("71783-F5: phone search mode when the All time read fails", () => {
  it("the search stays global: a song played yesterday is found", async () => {
    H.segAnswers = [TWO_DAYS];
    H.libBody = { ...LIB, tracks: [...LIB.tracks, ["Song Yesterday", "Artist", -1, -1, [0]]] };
    await mount();
    await flush(1_000);
    expect(selected()).toBe(T);
    island().onFocusChange(true); // the search box is tapped: search mode, the strip flips to All time
    render();
    await flush();
    await type("song yesterday");
    console.log(`71783-F5: selected ${selected()}; results ${JSON.stringify(results())}`);
    expect(selected()).toBe("all");
    expect(results()).toEqual([{ name: "Song Yesterday", plays: 1 }]);
  });

  it("(control) leaving search mode puts the day back", async () => {
    H.segAnswers = [TWO_DAYS];
    await mount();
    await flush(1_000);
    island().onFocusChange(true);
    render();
    await flush();
    island().onFocusChange(false);
    render();
    await flush();
    expect(selected()).toBe(T);
  });
});
