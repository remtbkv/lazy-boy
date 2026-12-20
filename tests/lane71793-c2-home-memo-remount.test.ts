// Lane 71793, lane 71782's C2: a return to Home starts with the search set and history this tab already built
// (src/app/(app)/home/home-memo.ts). Without it, each remount of DenHome read the browser's copy, waited for an idle
// callback, parsed, merged and rebuilt the set before search answered, and asked for the history half again.
// Known answers: after one mount whose payload pair landed, a second mount under the same manifest (1) answers a
// query from its first render, before any timer or request, (2) marks `lb:index-memo` and `lb:history-ready` in its
// first effects, and (3) does not ask SegmentHistory for the history half; under a moved manifest it reuses the set
// but asks for the history half again; a first mount in a fresh module marks no `lb:index-memo`. home-memo.ts's own
// rules (another uid gets nothing, the history only under the same non-empty manifest) are checked directly.
//
// Harness: lane 70174's hook-slot renderer as tests/lane71490-71489-2-den-home-survivors.test.ts carries it on this
// line (copied below unchanged, from its first import to its afterEach), plus an unmount that runs every effect's
// cleanup and empties the slots while the modules, and so the memo, stay loaded, as a client navigation leaves them.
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
  readStoredCopy: async () => null,
  writeStored: async () => {},
  // Land 71758: converge's den-home reads each copy through PayloadCopy; this one has no stored copy and asks
  // the stubbed fetch, as the port line's den-home did.
  PayloadCopy: class {
    read = async () => null;
    fetch = async (url: string) => {
      const r = (await fetch(url)) as unknown as { ok: boolean; text: () => Promise<string> };
      return r.ok ? JSON.parse(await r.text()) : null;
    };
  },
}));
// Land 71758: the real SearchPair runs the pair, as the port line's den-home ran it inline.
vi.mock("@/lib/search-pair", async (orig) => ({
  ...(await orig<typeof import("@/lib/search-pair")>()),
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
const island = () => named(tree, "SearchIsland")[0].props as { onQuery: (q: string) => void };
const songs = () => named(tree, "SongResult").length;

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


// ---- lane 71793: the remount ----------------------------------------------------------------
/** Home leaves the screen: every effect's cleanup runs and the instance's slots go; the modules stay. */
function unmount() {
  for (const s of H.slots) if (s?.kind === "effect" && typeof s.cleanup === "function") s.cleanup();
  H.slots = [];
}
/** Home mounts again in the same tab: one render and its effects, no timer advanced, no request answered. */
function remount(manifest: unknown) {
  props = { daily: STRIP, allTime: ALL, initialDay: T, initialTracks: [row("t1", "Song T")], manifest };
  render();
}
const marked = (spy: { mock: { calls: unknown[][] } }, name: string) => spy.mock.calls.filter((c) => c[0] === name).length;

describe("lane 71793 C2: a remount starts with the set and history this tab built", () => {
  it("same manifest: the query answers from the first render, both marks are made, the history half is not asked again", async () => {
    H.libBody = LIB;
    H.segBody = HIST;
    const mark = vi.spyOn(performance, "mark");
    await mount(MANIFEST);
    await flush(3000);
    expect(H.segFetches).toBe(1);
    expect(marked(mark, "lb:index-memo")).toBe(0);
    unmount();
    mark.mockClear();
    remount(MANIFEST);
    const memoMarks = marked(mark, "lb:index-memo");
    const readyMarks = marked(mark, "lb:history-ready");
    island().onQuery("song");
    render();
    const firstFrame = songs();
    await flush(3000);
    console.log(`lane 71793 C2: remount marks index-memo ${memoMarks} history-ready ${readyMarks}, first-frame rows ${firstFrame}, history fetches ${H.segFetches}`);
    expect(memoMarks).toBe(1);
    expect(readyMarks).toBe(1);
    expect(firstFrame).toBe(50);
    expect(H.segFetches).toBe(1);
  });

  it("moved manifest: the set is reused, the history half is asked for again", async () => {
    H.libBody = LIB;
    H.segBody = HIST;
    const mark = vi.spyOn(performance, "mark");
    await mount(MANIFEST);
    await flush(3000);
    unmount();
    mark.mockClear();
    remount(MOVED);
    expect(marked(mark, "lb:index-memo")).toBe(1);
    expect(marked(mark, "lb:history-ready")).toBe(0);
    await flush(3000);
    expect(H.segFetches).toBe(2);
    expect(marked(mark, "lb:history-ready")).toBe(1);
  });

  it("(control) a first mount in a fresh module has no memo: no index-memo mark, the history half is fetched", async () => {
    H.libBody = LIB;
    H.segBody = HIST;
    const mark = vi.spyOn(performance, "mark");
    await mount(MANIFEST);
    await flush(3000);
    expect(marked(mark, "lb:index-memo")).toBe(0);
    expect(H.segFetches).toBe(1);
  });
});

describe("lane 71793 C2: home-memo.ts's rules", () => {
  it("another uid gets nothing; the history only under the same non-empty manifest", async () => {
    const m = await import("@/app/(app)/home/home-memo");
    expect(m.readHomeMemo("u1", MANIFEST as never)).toBeNull();
    m.writeHomeMemo({ uid: "u1", manifest: m.manifestKey(MANIFEST as never), entries: [1, 2], playsKnown: true, history: HIST as never });
    expect(m.readHomeMemo("u2", MANIFEST as never)).toBeNull();
    expect(m.readHomeMemo("u1", MANIFEST as never)).toEqual({ entries: [1, 2], playsKnown: true, history: HIST });
    expect(m.readHomeMemo("u1", MOVED as never)?.history).toBeNull();
    expect(m.readHomeMemo("u1", null)?.history).toBeNull();
    m.writeHomeMemo({ uid: "u1", manifest: "", entries: [3], playsKnown: false, history: HIST as never });
    expect(m.readHomeMemo("u1", null)).toEqual({ entries: [3], playsKnown: false, history: null });
  });
});
