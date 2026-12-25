// Lane 71510 (findings 71356-6, 71356-7, 71356-8 of lane 71356's seeded mutant sample over
// den-home.tsx): three behaviors of Home's search that the full suite let a mutant through.
//   71356-6: before any payload settles, the server fallback's rows carry plays, so a song row
//            states them (playsKnown stays true until a settle says otherwise).
//   71356-7: an expanded artist lists its played songs most recently played first.
//   71356-8: a never-played song in a playlist still expands, to "In <playlist>".
//
// Lane 70174's harness (tests/lane70174-den-home-gaps.test.ts), cut to what these cases use: the
// repo has no DOM test environment, so DenHome is called as a function under a hook-slot renderer
// (useState with live setters, useRef, useMemo, deps-aware useEffect) that re-renders until no
// state changes, and the view is read back off the elements DenHome returns. Real: den-home.tsx
// and what it imports; stubbed: the history server actions, the search payload pair and its
// IndexedDB copy, the now-playing provider, the toast, the metrics beacon, the child components.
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
    searchRows: [] as unknown[],
    searchCalls: [] as string[],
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
  useNowPlaying: () => ({ playing: null, playingAt: () => T0 }),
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
  // The mount's refresh never answers: these cases are about the search, not the day list.
  refreshHistoryAction: () => new Promise(() => {}),
  dayTracksAction: () => Promise.reject(new Error("store down")),
  allTimePlaysAction: () => Promise.reject(new Error("store down")),
  dailyStatsAction: () => Promise.resolve([]),
  searchPlaysAction: (q: string) => {
    H.searchCalls.push(q);
    return Promise.resolve(H.searchRows);
  },
}));
vi.mock("@/app/(app)/home/day-cards", () => ({ DayCards: function DayCards() { return null; } }));
vi.mock("@/app/(app)/search-island", () => ({ SearchIsland: function SearchIsland() { return null; } }));
vi.mock("@/components/identity-track-menu", () => ({ IdentityTrackMenu: () => null }));

// ---- the world ----------------------------------------------------------------------------
const T0 = Date.parse("2026-12-10T17:00:00Z"); // noon Dec 10 in New York
const T = "2026-12-10";
const S = 1000;
const minute = (isoStr: string) => Date.parse(isoStr) / 60000;

type Row = {
  id: string; name: string; artist: string; uri: string; album: string | null; albumImage: string | null;
  durationMs: number | null; plays: number; lastPlayed: string; firstPlayed: string; source: string | null;
};
const row = (id: string, name: string, plays = 1, at = "2026-12-10T15:00:00.000Z"): Row => ({
  id, name, artist: "Artist", uri: `spotify:track:${id}`, album: null, albumImage: null,
  durationMs: 200 * S, plays, lastPlayed: at, firstPlayed: at, source: "Mix",
});
const STRIP = [{ day: T, plays: 1, uniqueTracks: 1, durationMs: 200 * S }];
const ALL = { plays: 1, durationMs: 200 * S, since: "2026-01-01T00:00:00.000Z" };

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
let props: { daily: unknown[]; allTime: unknown; initialDay: string; initialTracks: Row[] };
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
const island = () => named(tree, "SearchIsland")[0].props as { onQuery: (q: string) => void; children: unknown };
async function type(q: string) {
  island().onQuery(q);
  render();
  await flush(500); // past the fallback's 120 ms debounce
}
async function artistsMode() {
  const all: El[] = [];
  walk(island().children, all);
  const btn = all.find((e) => e.type === "button" && e.props.children === copy("HM67"))!;
  (btn.props.onClick as () => void)();
  render();
  await flush(500);
}
/** The text of a rendered element tree: every string and number child, in order. */
function text(node: unknown): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(text).join("");
  if (node && typeof node === "object" && "props" in node) return text((node as El).props.children);
  return "";
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(T0);
  vi.resetModules();
  Object.assign(H, { slots: [], i: 0, effects: [], dirty: false, searchRows: [], searchCalls: [], pair: null });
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

describe("71510: Home's search rows (den-home.tsx)", () => {
  it("71356-6: before any payload settles, a server-fallback row states its plays (playsKnown true)", async () => {
    H.searchRows = [row("r1", "Road Song", 2, "2026-12-09T15:00:00.000Z")];
    await mount();
    await type("road");
    const rows = named(tree, "SongResult");
    console.log(`71356-6: searchPlaysAction calls ${JSON.stringify(H.searchCalls)}, rows ${rows.length}, playsKnown ${rows[0]?.props.playsKnown}`);
    expect(H.searchCalls).toEqual(["road"]);
    expect(rows.map((e) => (e.props.entry as { name: string }).name)).toEqual(["Road Song"]);
    expect(rows[0].props.playsKnown).toBe(true);
  });

  it("71356-7: an expanded artist lists its played songs most recently played first", async () => {
    // "A song" played Dec 1 and "B song" played Dec 9, by one artist; newest-first payload.
    const hist = {
      images: [],
      albums: [],
      sources: ["Mix"],
      tracks: [
        ["A song", "Solo", -1, -1, 200_000],
        ["B song", "Solo", -1, -1, 200_000],
      ],
      plays: [
        [1, minute("2026-12-09T15:00:00Z"), 0],
        [0, minute("2026-12-01T15:00:00Z"), 0],
      ],
    };
    await mount();
    H.pair!.d.onSettle({ status: "memory", build: true, playsKnown: true, lib: null, hist }, hist);
    render();
    await flush();
    await type("solo");
    await artistsMode();
    const groups = named(tree, "ArtistResult").map((e) => e.props.group as { artist: string; entries: { name: string }[] });
    const order = groups.map((g) => [g.artist, g.entries.map((e) => e.name)]);
    console.log(`71356-7: artist rows ${JSON.stringify(order)}`);
    expect(order).toEqual([["Solo", ["B song", "A song"]]]);
  });

  it("71356-8: a never-played song in a playlist expands to the playlists it sits in", async () => {
    // SongResult is not exported: take it off a rendered row, then call it as a function.
    const lib = { images: [], albums: [], playlists: ["Road"], tracks: [["Quiet", "Artist", -1, -1, [0]]] };
    await mount();
    H.pair!.d.onSettle({ status: "memory", build: true, playsKnown: true, lib, hist: null }, null);
    render();
    await flush();
    await type("quiet");
    const el = named(tree, "SongResult")[0];
    const entry = el.props.entry as { plays: unknown[]; playlists: string[] };
    expect(entry.plays).toEqual([]);
    expect(entry.playlists).toEqual(["Road"]);
    const SongResult = el.type as (p: unknown) => unknown;
    H.slots = [];
    H.i = 0;
    const out = SongResult({ entry, index: 0, expanded: true, onToggle: () => {}, playsKnown: true });
    const items = (() => {
      const all: El[] = [];
      walk(out, all);
      return all.filter((e) => e.type === "li").map((e) => text(e));
    })();
    console.log(`71356-8: expanded never-played row's items ${JSON.stringify(items)}`);
    expect(items).toContain(copy("HM83", { playlists: "Road" }));
  });
});
