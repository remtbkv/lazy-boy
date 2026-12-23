// Lane 71753, row R6 of lane 71734's table, Home's half: a track change fires one history refresh.
// den-home.tsx ran refreshHistoryAction at the change and again 4 s later, "the 4s echo" for
// Spotify's recently-played lag; the action harvests nothing now (history-actions.ts, "It calls
// nobody") and the tick stores the finished play up to 2 minutes later, so the echo was a second
// round trip that could see nothing the first did not.
// Harness: lane 71490's (tests/lane71490-71489-2-den-home-survivors.test.ts, lane 70174's renderer),
// copied with the now-playing provider answering H.playing, so a test can change the song.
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
    playing: null as unknown,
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
  useNowPlaying: () => ({ playing: H.playing, playingAt: () => 0 }),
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
  slotFor: () => "slot",
  historyOk: () => true,
  libraryOk: () => true,
  readStored: async () => null,
  writeStored: async () => {},
  // converge/final's Home keeps its payload copies in PayloadCopy (lane 71758, as lane70174's mock).
  PayloadCopy: class {
    read = async () => null;
    fetch = () => new Promise(() => {});
  },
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
  // converge/final's Home pairs its payloads in SearchPair (lane 71758, as lane70174's mock).
  SearchPair: class {
    constructor(public d: unknown) {}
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
const row = (id: string, name: string) => ({
  id, name, artist: "Artist", uri: `spotify:track:${id}`, album: null, albumImage: null,
  durationMs: 200_000, plays: 1, lastPlayed: "2026-12-10T15:00:00.000Z",
  firstPlayed: "2026-12-10T15:00:00.000Z", source: "Mix",
});
const STRIP = [{ day: T, plays: 1, uniqueTracks: 1, durationMs: 200_000 }];
const ALL = { plays: 1, durationMs: 200_000, since: "2026-01-01T00:00:00.000Z" };
const MANIFEST = { epoch: "0", segments: [["2026-12", 3, 1], ["2026-11", 2, 4]] };
const answer = (extra: Record<string, unknown> = {}) => ({
  ok: true, added: 0, daily: STRIP, allTime: ALL, day: null, tracks: null, newPlays: null, historyBehind: false,
  ...extra,
});

// ---- the renderer (lane 70174's) ----------------------------------------------------------
let DenHome: (p: unknown) => unknown;
let props: unknown;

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
    listeners: new Map(), observers: [], playing: null,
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


const song = (id: string) => ({ track: { id, title: `song ${id}`, artist: "Artist", albumImage: null, album: null }, isPlaying: true, progressMs: 1_000, durationMs: 200_000, context: null });

describe("R6: a track change fires one refresh", () => {
  it("a change of song runs refreshHistoryAction once, and nothing more in the next 30 s", async () => {
    H.playing = song("a");
    await mount(MANIFEST);
    await flush(50_000); // past the mount's refreshes
    const before = H.refreshes.length;
    H.playing = song("b");
    render();
    await flush(0);
    expect(H.refreshes.length - before).toBe(1);
    await flush(30_000);
    expect(H.refreshes.length - before).toBe(1);
  });

  it("(control) each further change runs its own refresh", async () => {
    H.playing = song("a");
    await mount(MANIFEST);
    await flush(50_000);
    const before = H.refreshes.length;
    for (const id of ["b", "c", "d"]) {
      H.playing = song(id);
      render();
      await flush(10_000);
    }
    expect(H.refreshes.length - before).toBe(3);
  });
});
