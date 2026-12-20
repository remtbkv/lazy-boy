// Lane 71793, lane 71782's C4 (its second half), through DenHome: a repeat visit's mount reads the set record the last
// visit stored (src/app/(app)/home/search-set.ts) and searches from it, and the network pair's own settle stores the
// set it built, at idle. Known answers: with a stored set of 60 songs and both network halves failing, a query
// paints 50 rows (RESULT_PAGE) and lb:index-idb is marked, where before the mount had no set and the box fell back to
// the server search (0 rows here); with both halves landing, one "set" record is written, naming this user, holding
// the 121 entries the pair built (120 library songs and the one played song).
//
// Harness: lane 70174's hook-slot renderer as tests/lane71490-71489-2-den-home-survivors.test.ts carries it on this
// line (copied from its first import to its afterEach), with its search-cache mock replaced by one that answers the
// "set" slot from C4.setRecord and records every writeStored.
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
const C4 = vi.hoisted(() => ({ setRecord: null as unknown, writes: [] as [string, string][] }));
vi.mock("@/lib/search-cache", () => ({
  idbKV: () => ({}),
  slotFor: (_u: string, kind: string) => kind,
  historyOk: () => true,
  libraryOk: () => true,
  readStoredCopy: async (_kv: unknown, slot: string) =>
    slot === "set" && C4.setRecord ? { body: C4.setRecord, etag: null } : null,
  writeStored: async (_kv: unknown, slot: string, _v: unknown, text: string) => void C4.writes.push([slot, text]),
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


// ---- lane 71793: C4, the set record at mount ---------------------------------------------------
describe("lane 71793 C4: a repeat visit searches from the stored set", () => {
  it("a stored set answers a query at mount while both network halves fail", async () => {
    const { setBody } = await import("@/app/(app)/home/search-set");
    const songs60 = Array.from({ length: 60 }, (_, i) => {
      const name = `Song ${String(i).padStart(2, "0")}`;
      return {
        key: `stored\n${name.toLowerCase()}`, name, artist: "Stored", image: null, album: null, playlists: ["P"],
        plays: [], fn: name.toLowerCase(), fa: "stored",
      };
    });
    C4.setRecord = JSON.parse(JSON.stringify(setBody("ownerownerow", songs60, false)));
    C4.writes = [];
    H.libBody = null;
    H.segBody = null;
    const mark = vi.spyOn(performance, "mark");
    await mount(MANIFEST);
    await type("song");
    const rows = songs();
    const idb = mark.mock.calls.filter((c) => c[0] === "lb:index-idb").length;
    console.log(`lane 71793 C4: rows from the stored set ${rows}, index-idb marks ${idb}`);
    expect(rows).toBe(50);
    expect(idb).toBe(1);
  });

  it("the pair's settle stores its set: one record for this user with the 121 entries it built", async () => {
    C4.setRecord = null;
    C4.writes = [];
    H.libBody = LIB;
    H.segBody = HIST;
    await mount(MANIFEST);
    await flush(3000);
    const sets = C4.writes.filter(([slot]) => slot === "set");
    console.log(`lane 71793 C4: set writes ${sets.length}, other writes ${C4.writes.length - sets.length}`);
    expect(sets).toHaveLength(1);
    const body = JSON.parse(sets[0][1]);
    expect(body.u).toBe("ownerownerow");
    expect(body.k).toBe(true);
    expect(body.e).toHaveLength(121);
  });
});
