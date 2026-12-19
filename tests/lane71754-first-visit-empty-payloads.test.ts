// Lane 71754, lane 71740 A3: a new user's first Home visit answers both search payloads empty (the
// first harvest and the library scan are still running). Two things kept the visit empty:
//  - home-recovery.ts settlePayloads kept both empty request refs, so loadIndex never fetched again;
//    an empty half now drops its ref and retries after the 30 s window, as a failed half does;
//  - the refresh sent sinceMinute = null whenever the held history had no plays, so the server's
//    delta never delivered the first plays; it now sends 0 when a body is held with no plays.
// Harness: lane 71490's den-home renderer (via tests/lane71754-home-strip-on-press.test.ts), with
// the page's payload fetches counted. No manifest, so the history half is /api/search/history.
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
    stripCalls: [] as unknown[][],
    fetches: [] as string[],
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
// Lane 71758: converge/final's Home loads both payloads through search-cache.ts PayloadCopy and
// search-pair.ts SearchPair, which call home-recovery.ts settlePayloads. Both stay real here over
// an empty in-memory store, so the fetches below are the ones Home makes.
vi.mock("@/lib/search-cache", async (orig) => ({
  ...(await orig<typeof import("@/lib/search-cache")>()),
  idbKV: () => ({
    keys: async () => [],
    get: async () => undefined,
    replace: async () => {},
    del: async () => {},
    clear: async () => {},
  }),
  historyOk: () => true,
  libraryOk: () => true,
}));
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
  dailyStatsAction: (...args: unknown[]) => {
    H.stripCalls.push(args);
    return Promise.resolve(LONG_STRIP);
  },
  searchPlaysAction: () => Promise.resolve([]),
}));
vi.mock("@/app/(app)/home/day-cards", () => ({ DayCards: function DayCards() { return null; } }));
vi.mock("@/app/(app)/search-island", () => ({ SearchIsland: function SearchIsland() { return null; } }));
vi.mock("@/components/identity-track-menu", () => ({ IdentityTrackMenu: () => null }));

// ---- the world ----------------------------------------------------------------------------
const T0 = Date.parse("2026-12-10T17:00:00Z"); // noon Dec 10 in New York
const T = "2026-12-10";
const row = (id: string, name: string) => ({
  id, name, artist: "Artist", uri: `spotify:track:${id}`, album: null, albumImage: null,
  durationMs: 200_000, plays: 1, lastPlayed: "2026-12-10T15:00:00.000Z",
  firstPlayed: "2026-12-10T15:00:00.000Z", source: "Mix",
});
const STRIP = [{ day: T, plays: 1, uniqueTracks: 1, durationMs: 200_000 }];
// What the whole-strip read answers: thirty days, newest first.
const LONG_STRIP = Array.from({ length: 30 }, (_, i) => ({
  day: new Date(Date.parse(`${T}T12:00:00Z`) - i * 86_400_000).toISOString().slice(0, 10),
  plays: 1, uniqueTracks: 1, durationMs: 200_000,
}));
const ALL = { plays: 1, durationMs: 200_000, since: "2026-01-01T00:00:00.000Z" };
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
beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(T0);
  vi.resetModules();
  Object.assign(H, {
    slots: [], i: 0, effects: [], dirty: false, refreshes: [], answer: () => answer(), segFetches: 0,
    segBody: null, libBody: null, histBody: null, setManifestCalls: [], setManifestSays: false,
    listeners: new Map(), observers: [], stripCalls: [], fetches: [],
  });
  vi.stubGlobal("fetch", async (url: string) => {
    H.fetches.push(url);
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

const EMPTY_LIB = { images: [], albums: [], playlists: [], tracks: [] };
const EMPTY_HIST = { images: [], albums: [], sources: [], tracks: [], plays: [] };
const LIB = { images: [], albums: [], playlists: ["P"], tracks: [["Library Only", "Artist L", -1, -1, [0]]] };
const island = () => named(tree, "SearchIsland")[0].props as { onQuery: (q: string) => void };
async function type(q: string) {
  island().onQuery(q);
  render();
  await flush(200);
}
const songs = () => named(tree, "SongResult").length;
const libFetches = () => H.fetches.filter((u) => u.includes("/api/search/library")).length;

describe("71740 A3: a first visit with both payloads empty", () => {
  it("the next refresh asks from minute 0 and the first harvest's plays reach search", async () => {
    H.libBody = EMPTY_LIB;
    H.histBody = EMPTY_HIST;
    // The server's delta: the first plays, for a refresh that asks from minute 0.
    H.answer = () =>
      H.refreshes[H.refreshes.length - 1][2] === 0 ? answer({ newPlays: [row("s1", "First Harvest Song")] }) : answer();
    await mount(null);
    await flush(1_000); // the payloads land empty (loadIndex at 800 ms)
    // The 2-minute refresh: the 4 s echo that asked first went with lane 71734 R6 (lane 71758).
    await flush(125_000);
    expect(H.refreshes.some((a) => a[2] === 0)).toBe(true);
    await type("First Harvest");
    expect(songs()).toBe(1);
  });

  it("an empty library half is fetched again after the retry window, so a finished scan reaches search", async () => {
    H.libBody = EMPTY_LIB;
    H.histBody = EMPTY_HIST;
    await mount(null);
    await flush(1_000);
    expect(libFetches()).toBe(1);
    H.libBody = LIB;
    await flush(31_000);
    await type("Library Only");
    expect(libFetches()).toBe(2);
    expect(songs()).toBe(1);
  });

  it("control: within the retry window a query fetches nothing again", async () => {
    H.libBody = EMPTY_LIB;
    H.histBody = EMPTY_HIST;
    await mount(null);
    await flush(1_000);
    await type("anything");
    expect(libFetches()).toBe(1);
  });
});

