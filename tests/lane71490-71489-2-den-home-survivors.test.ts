// Lane 71490, finding 71489-2 (den-home.tsx half): three of lane 71489's mutant survivors (seed 71489) hid
// behavior main gets right and no test pinned. Each case is a known answer main passes and the named mutant fails.
//  - survivor 32, doRefresh's catch-up `refreshHistoryAction(want, daily.length, since, true)` as `false`: a tab
//    made visible again would stop asking for the segment manifest (Codex review item 12, lane 71486).
//  - survivor 22, `if (seg && r.manifest && seg.setManifest(r.manifest)) pairRef.current?.refetchHistory();` as
//    `seg || ...`: with segments loaded, every refresh would refetch the history half, moved segments or not.
//  - survivor 21, the result sentinel's `return () => io.disconnect();` deleted: each re-made IntersectionObserver
//    would stay live, so one sentinel in view grows the window once per stale observer.
//
// [Lane 71601's port onto mu/deploy-p4a: this line's den-home keeps the payload pair inline and has no PayloadCopy,
// so the harness mocks this line's search-cache exports and SegmentHistory alone, counts a refetch as one more
// SegmentHistory.fetch() after the mount's, and answers the page's own library and history requests through a
// stubbed global fetch. The cases and their expectations are main's.]
// Harness: lane 70174's, as tests/lane71504-den-home-search-effect.test.ts uses it. The repo has no DOM test
// environment, so DenHome is called as a function under a small hook-slot renderer (useState with live setters,
// useRef, useMemo, deps-aware useEffect with cleanups, one slot per call in call order), re-rendered until no
// state changes, with fake timers. Real: den-home.tsx and the pure modules it imports. Stubbed: the history server
// actions (refreshHistoryAction records its arguments and answers H.answer()), the payload pair (refetchHistory
// counts), SegmentHistory (setManifest records and answers H.setManifestSays), IntersectionObserver (instances
// recorded with their disconnects), the document (visibilitychange listeners kept so a test can fire one), the
// now-playing provider, the toast, the metrics beacon and the child components that touch the browser.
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
type FakeIO = { cb: (seen: { isIntersecting: boolean }[]) => void; observed: unknown[]; disconnected: boolean };

const H = vi.hoisted(() => {
  process.env.TZ = "America/New_York";
  return {
    slots: [] as Slot[],
    i: 0,
    effects: [] as (() => void)[],
    dirty: false,
    segFetches: 0,
    segBody: null as unknown,
    libBody: null as unknown,
    histBody: null as unknown,
    refreshes: [] as unknown[][],
    answer: (() => null) as () => unknown,
    get refetches() {
      return Math.max(0, this.segFetches - 1);
    },
    setManifestCalls: [] as unknown[],
    setManifestSays: false,
    listeners: new Map<string, (() => void)[]>(),
    observers: [] as FakeIO[],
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
  slotFor: () => "slot",
  historyOk: () => true,
  libraryOk: () => true,
  readStored: async () => null,
  writeStored: async () => {},
}));
vi.mock("@/lib/search-pair", () => ({
  SegmentHistory: class {
    constructor(public d: unknown) {}
    setManifest(m: unknown) {
      H.setManifestCalls.push(m);
      return H.setManifestSays;
    }
    async read() {
      return null;
    }
    fetch() {
      H.segFetches++;
      return Promise.resolve(H.segBody);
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
const MOVED = { epoch: "0", segments: [["2026-12", 4, 1], ["2026-11", 2, 4]] };
// 120 library songs, so "song" matches more than one page (RESULT_PAGE, 50) and the sentinel is painted.
const LIB = {
  images: [],
  albums: [],
  playlists: ["P"],
  tracks: Array.from({ length: 120 }, (_, i) => [`Song ${String(i).padStart(3, "0")}`, `Artist ${i}`, -1, -1, [0]]),
};
const HIST = {
  images: [],
  albums: [],
  sources: ["Mix"],
  tracks: [["Song Played", "Artist", -1, -1, 0]],
  plays: [[0, minute("2026-12-10T15:00:00Z"), 0]],
};
const answer = (extra: Record<string, unknown> = {}) => ({
  ok: true, added: 0, daily: STRIP, allTime: ALL, day: null, tracks: null, newPlays: null, historyBehind: false,
  ...extra,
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
async function mount(manifest: unknown) {
  props = { daily: STRIP, allTime: ALL, initialDay: T, initialTracks: [row("t1", "Song T")], manifest };
  DenHome = (await import("@/app/(app)/home/den-home")).DenHome as never;
  render();
  await flush();
}
/** The tab comes back into view: every visibilitychange listener runs (document.visibilityState is "visible"). */
async function becomeVisible() {
  for (const f of H.listeners.get("visibilitychange") ?? []) f();
  await flush();
}
const island = () => named(tree, "SearchIsland")[0].props as { onQuery: (q: string) => void };
async function type(q: string) {
  island().onQuery(q);
  render();
  await flush(200);
}
const songs = () => named(tree, "SongResult").length;
const sentinel = () => all(tree).find((e) => e.type === "div" && e.props.className === "h-px" && e.props.ref);

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(T0);
  vi.resetModules();
  Object.assign(H, {
    slots: [], i: 0, effects: [], dirty: false, refreshes: [], answer: () => answer(), segFetches: 0,
    segBody: null, libBody: null, histBody: null, setManifestCalls: [], setManifestSays: false,
    listeners: new Map(), observers: [],
  });
  vi.stubGlobal("fetch", async (url: string) => {
    const body = url.includes("/api/search/library") ? H.libBody : url.includes("/api/search/history") ? H.histBody : null;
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
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      io: FakeIO;
      constructor(cb: FakeIO["cb"]) {
        this.io = { cb, observed: [], disconnected: false };
        H.observers.push(this.io);
      }
      observe(el: unknown) {
        this.io.observed.push(el);
      }
      disconnect() {
        this.io.disconnected = true;
      }
    },
  );
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("71489-2 survivor 32: a tab made visible again asks for the segment manifest", () => {
  it("with segments, the mount's refreshes send no fourth argument and the catch-up sends true", async () => {
    await mount(MANIFEST);
    await flush(50_000); // past the 4 s echo and the 45 s ambient gap
    const atMount = H.refreshes.length;
    await becomeVisible();
    console.log(`71489-2 survivor 32: refreshHistoryAction calls ${JSON.stringify(H.refreshes)}`);
    expect(atMount).toBeGreaterThan(0);
    expect(H.refreshes.slice(0, atMount).every((a) => a[3] === undefined)).toBe(true);
    expect(H.refreshes).toHaveLength(atMount + 1);
    expect(H.refreshes[atMount][3]).toBe(true);
  });

  it("(control) without a manifest on the page (no segments), the catch-up asks for none", async () => {
    await mount(null);
    await flush(50_000);
    const atMount = H.refreshes.length;
    await becomeVisible();
    expect(H.refreshes).toHaveLength(atMount + 1);
    expect(H.refreshes[atMount][3]).toBeUndefined();
  });
});

describe("71489-2 survivor 22: a refresh refetches the history half only when a segment moved", () => {
  it("a manifest the segments already hold refetches nothing; a moved one refetches once", async () => {
    H.answer = () => answer({ manifest: MANIFEST });
    H.setManifestSays = false;
    await mount(MANIFEST);
    await flush(50_000);
    const unmoved = H.setManifestCalls.length;
    console.log(`71489-2 survivor 22: after ${H.refreshes.length} refreshes, setManifest ${unmoved} times, refetches ${H.refetches}`);
    expect(unmoved).toBeGreaterThan(0);
    expect(H.refetches).toBe(0);

    H.answer = () => answer({ manifest: MOVED });
    H.setManifestSays = true;
    await becomeVisible();
    expect(H.setManifestCalls.at(-1)).toEqual(MOVED);
    expect(H.refetches).toBe(1);
  });

  it("(control) an answer without a manifest and not behind refetches nothing", async () => {
    H.answer = () => answer();
    H.setManifestSays = true;
    await mount(MANIFEST);
    await flush(50_000);
    await becomeVisible();
    expect(H.setManifestCalls).toEqual([]);
    expect(H.refetches).toBe(0);
  });
});

describe("71489-2 survivor 21: the result sentinel's observer is disconnected when the next page is painted", () => {
  it("one page grows per sentinel sighting, and only the newest observer stays live", async () => {
    H.libBody = LIB;
    H.histBody = HIST;
    await mount(null);
    render();
    await flush();
    await type("song");
    const s = sentinel();
    expect(songs()).toBe(50);
    expect(s).toBeDefined();
    // No DOM attaches the ref, so the test does: then a new query re-runs the effect, which observes it.
    (s!.props.ref as { current: unknown }).current = { tagName: "DIV" };
    await type("son");
    expect(H.observers).toHaveLength(1);
    const first = H.observers[0];
    expect(first.observed).toHaveLength(1);
    first.cb([{ isIntersecting: true }]);
    await flush();
    console.log(
      `71489-2 survivor 21: painted ${songs()}; observers ${JSON.stringify(H.observers.map((o) => o.disconnected))}`,
    );
    expect(songs()).toBe(100);
    expect(H.observers).toHaveLength(2);
    expect(first.disconnected).toBe(true);
    expect(H.observers.filter((o) => !o.disconnected)).toHaveLength(1);
    // The live observer paints the last rows (120 library songs and the history's "Song Played"); with every row
    // painted the sentinel is gone and no observer stays live.
    H.observers[1].cb([{ isIntersecting: true }]);
    await flush();
    expect(songs()).toBe(121);
    expect(H.observers.filter((o) => !o.disconnected)).toHaveLength(0);
  });
});
