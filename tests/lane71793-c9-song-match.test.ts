// Lane 71793, lane 71782's C9: a keystroke in Home's search box answers songs with one pass over the set in recency
// order, no sort (src/app/(app)/home/song-match.ts). Known answers:
//  - matchSongs gives the same rows in the same order as den-home's former per-keystroke filter and stable sort by
//    (tier, newest play, name), copied below as the reference, for a seeded set with exact, prefix and substring
//    titles, never-played songs, same-minute ties and duplicate names, over twelve queries;
//  - through DenHome (lane 70174's hook-slot renderer, as tests/lane71490-71489-2-den-home-survivors.test.ts carries
//    it on this line, copied unchanged from its first import to its afterEach), three keystrokes sort the set of
//    entries at most once in all, where the per-keystroke sort sorted on each.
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
async function type(q: string) {
  island().onQuery(q);
  render();
  await flush(200);
}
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


// ---- lane 71793: C9 -------------------------------------------------------------------------
type E = { name: string; fn: string; plays: { minute: number }[]; id: number };
/** Den-home's songs answer before C9, unscoped: filter, then a stable sort by (tier, newest play, name). */
function reference(set: E[], q: string): E[] {
  const t = (hay: string) => (hay === q ? 0 : hay.startsWith(q) ? 1 : 2);
  const hits = set.filter((e) => e.fn.includes(q));
  hits.sort(
    (a, b) => t(a.fn) - t(b.fn) || (b.plays[0]?.minute ?? -1) - (a.plays[0]?.minute ?? -1) || a.name.localeCompare(b.name),
  );
  return hits;
}
function seeded(n: number): E[] {
  let s = 71793;
  const r = () => ((s = (s * 1103515245 + 12345) % 2147483648) / 2147483648);
  const words = ["love", "the", "night", "lover", "loved", "a", "Love", "the night", "night love", "glove", "Ève", "zeta"];
  const out: E[] = [];
  for (let i = 0; i < n; i++) {
    const name = `${words[Math.floor(r() * words.length)]}${r() < 0.5 ? "" : ` ${words[Math.floor(r() * words.length)]}`}`;
    const played = r() < 0.6;
    // Few distinct minutes, so the comparator ties often and the set's own order decides.
    const plays = played ? [{ minute: 1000 + Math.floor(r() * 40) }] : [];
    out.push({ id: i, name, fn: name.toLowerCase(), plays });
  }
  return out;
}

describe("lane 71793 C9: matchSongs equals the per-keystroke filter and sort", () => {
  it("same rows, same order, twelve queries over a 3,000-song seeded set", async () => {
    const { matchSongs } = await import("@/app/(app)/home/song-match");
    const set = seeded(3000);
    const queries = ["a", "e", "l", "lo", "love", "lover", "the", "the night", "night love", "zeta", "ève", "qqq"];
    for (const q of queries) {
      const want = reference(set, q).map((e) => e.id);
      const got = matchSongs(set, q).map((e) => e.id);
      expect(got, q).toEqual(want);
    }
  });
});

describe("lane 71793 C9: a keystroke does not sort the set", () => {
  it("three queries sort an array of entries at most once in all", async () => {
    H.libBody = LIB;
    H.segBody = HIST;
    await mount(MANIFEST);
    await flush(3000);
    const orig = Array.prototype.sort;
    let entrySorts = 0;
    Array.prototype.sort = function (this: unknown[], cmp?: (a: unknown, b: unknown) => number) {
      if (this.length > 1 && typeof (this[0] as { fn?: unknown })?.fn === "string") entrySorts++;
      return orig.call(this, cmp);
    } as typeof Array.prototype.sort;
    try {
      await type("s");
      await type("so");
      await type("song");
    } finally {
      Array.prototype.sort = orig;
    }
    console.log(`lane 71793 C9: entry-array sorts over three keystrokes ${entrySorts}, rows ${songs()}`);
    expect(songs()).toBe(50);
    expect(entrySorts).toBeLessThanOrEqual(1);
  });
});
