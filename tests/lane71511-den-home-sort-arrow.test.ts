// Lane 71511 (findings 71356-11, 71356-13, 71356-14 from lane 71356's seeded mutant sample over
// den-home.tsx): three behaviors a user sees that a one-line mutant changed with the full suite
// green. The sorted column's arrow points up for ascending (SortHead); the row the handoff mints
// carries the playing song's length, so Length is not "—" until the next refresh (finish); and
// while a new query waits on the server fallback the list says "Searching…" rather than the
// previous answer's rows filtered by the new query (fallbackEntries).
// The harness below is lane 70174's (tests/lane70174-den-home-gaps.test.ts), as copied by lane
// 70755 (tests/lane70755-den-home-mint-gaps.test.ts), unchanged except that searchPlaysAction
// answers H.searchRows and records each query in H.searchCalls, and the unused `cards` helper is
// deleted for eslint.
//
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
  // Day keys below are New York days; den-home buckets with the runtime's zone.
  process.env.TZ = "America/New_York";
  return {
    slots: [] as Slot[],
    i: 0,
    effects: [] as (() => void)[],
    dirty: false,
    phone: false,
    playing: null as unknown,
    playingAt: 0,
    refresh: [] as { args: unknown[]; resolve: (v: unknown) => void }[],
    dayCalls: [] as string[],
    days: new Map<string, unknown>(),
    allTimeRows: "fail" as unknown,
    dailyCalls: 0,
    allDaily: [] as unknown[],
    held: null as unknown,
    refetches: 0,
    pair: null as null | { d: { onSettle: (s: unknown, h: unknown) => void } },
    toasts: [] as string[],
    events: [] as { kind: string; meta: string }[],
    listeners: new Map<string, (() => void)[]>(),
    searchRows: [] as unknown[],
    searchCalls: [] as string[],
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
  useNowPlaying: () => ({ playing: H.playing, playingAt: () => H.playingAt }),
}));
vi.mock("@/app/(app)/use-search-mode", () => ({ usePhone: () => H.phone, useSearchMode: () => {} }));
vi.mock("@/lib/tab-reset", () => ({ useTabReset: () => {} }));
vi.mock("@/lib/toast", () => ({
  toast: { error: (m: string) => void H.toasts.push(m), success: () => {} },
}));
vi.mock("@/lib/metrics-client", () => ({
  recordAppEvent: (kind: string, meta: string) => void H.events.push({ kind, meta }),
  discardMetrics: () => {},
}));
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
      return H.held;
    }
    async patchHistory() {
      return null;
    }
    refetchHistory() {
      H.refetches++;
    }
  },
}));
vi.mock("@/app/(app)/history-actions", () => ({
  refreshHistoryAction: (...args: unknown[]) =>
    new Promise((resolve) => void H.refresh.push({ args, resolve })),
  dayTracksAction: (day: string) => {
    H.dayCalls.push(day);
    const v = H.days.get(day);
    return v === undefined || v === "fail" ? Promise.reject(new Error("store down")) : Promise.resolve(v);
  },
  allTimePlaysAction: () =>
    H.allTimeRows === "fail" ? Promise.reject(new Error("store down")) : Promise.resolve(H.allTimeRows),
  dailyStatsAction: () => {
    H.dailyCalls++;
    return Promise.resolve(H.allDaily);
  },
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

const answer = (id: string, title: string, progressMs: number, durationMs = 200 * S) => ({
  track: { id, title, artist: "Artist", album: null, albumImage: null },
  isPlaying: true,
  progressMs,
  durationMs,
  context: { name: "Mix" },
});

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
async function mount(initialDaily = STRIP, initialDay = T, initialTracks: Row[] = [row("t1", "Song T")]) {
  props = { daily: initialDaily, allTime: ALL, initialDay, initialTracks };
  DenHome = (await import("@/app/(app)/home/den-home")).DenHome as never;
  render();
  await flush();
}
const tracks = () => H.slots.find((s) => s.kind === "state" && s.init === props.initialTracks)!.v as Row[];
/** Answer the i-th refreshHistoryAction call. */
async function answerRefresh(i: number, v: unknown) {
  H.refresh[i].resolve(v);
  await flush();
}
const NOT_OK = { ok: false };

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(T0);
  vi.resetModules();
  Object.assign(H, {
    slots: [], i: 0, effects: [], dirty: false, phone: false, playing: null, playingAt: T0,
    refresh: [], dayCalls: [], days: new Map(), allTimeRows: "fail", dailyCalls: 0,
    allDaily: STRIP, held: null, refetches: 0, pair: null, toasts: [], events: [], listeners: new Map(),
    searchRows: [], searchCalls: [],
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
    addEventListener: (t: string, fn: () => void) => H.listeners.set(t, [...(H.listeners.get(t) ?? []), fn]),
    removeEventListener: (t: string, fn: () => void) =>
      H.listeners.set(t, (H.listeners.get(t) ?? []).filter((f) => f !== fn)),
  });
  vi.stubGlobal("requestAnimationFrame", (cb: () => void) => setTimeout(cb, 16));
  vi.stubGlobal("cancelAnimationFrame", (h: ReturnType<typeof setTimeout>) => clearTimeout(h));
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const island = () => named(tree, "SearchIsland")[0].props as { onQuery: (q: string) => void };
const songs = () => named(tree, "SongResult").map((e) => (e.props.entry as { name: string }).name);
/** The results box's state, as data-hydrated says it: "0" while waiting on the server fallback. */
const hydrated = () => {
  const all: El[] = [];
  walk(tree, all);
  return all.find((e) => "data-search-results" in e.props)?.props["data-hydrated"];
};
const texts = () => {
  const all: El[] = [];
  walk(tree, all);
  return all.flatMap((e) => (typeof e.props.children === "string" ? [e.props.children] : []));
};

// 120 s: on a loaded Mac a case can run past vitest's 15 s (lane 70691's note).
describe("71511: the sort arrow, the minted row's length, the fallback's wait", { timeout: 120_000 }, () => {
  it("71356-11: the sorted column's arrow points up for ascending and down for descending", async () => {
    const { ArrowUp, ArrowDown } = await import("lucide-react");
    await mount();
    await answerRefresh(0, NOT_OK);
    const heads = named(tree, "SortHead");
    const on = heads.filter((e) => e.props.sort === e.props.k);
    expect(heads.length).toBeGreaterThan(1);
    expect(on).toHaveLength(1);
    const icons = (dir: "asc" | "desc") => {
      const out: El[] = [];
      walk((on[0].type as (p: unknown) => unknown)({ ...on[0].props, dir }), out);
      return out.filter((e) => e.type === ArrowUp || e.type === ArrowDown).map((e) => (e.type === ArrowUp ? "up" : "down"));
    };
    console.log(`71356-11: active ${on[0].props.k}, asc ${icons("asc")}, desc ${icons("desc")}`);
    expect(icons("asc")).toEqual(["up"]);
    expect(icons("desc")).toEqual(["down"]);
    // An inactive header shows no arrow either way.
    const off = heads.find((e) => e.props.sort !== e.props.k)!;
    const none: El[] = [];
    walk((off.type as (p: unknown) => unknown)({ ...off.props, dir: "asc" }), none);
    expect(none.filter((e) => e.type === ArrowUp || e.type === ArrowDown)).toHaveLength(0);
  });

  it("71356-13: the row a finished song mints carries the playing song's length", async () => {
    // The 70755 control: Song A (200 s) is current for its whole length, then Song B takes the bar.
    const TODAY = [row("t1", "Song T")];
    H.playing = answer("a1", "Song A", 0);
    H.playingAt = T0;
    await mount(STRIP, T, TODAY);
    await answerRefresh(0, NOT_OK);
    for (const [dt, a] of [[150 * S, answer("a1", "Song A", 150 * S)], [200 * S, answer("b1", "Song B", 0)]] as const) {
      vi.setSystemTime(T0 + dt);
      H.playing = a;
      render();
    }
    await flush();
    const a = tracks().find((r) => r.name === "Song A");
    console.log(`71356-13: minted Song A ${JSON.stringify(a && { plays: a.plays, durationMs: a.durationMs })}`);
    expect(a).toMatchObject({ plays: 1, durationMs: 200 * S });
  });

  it("71356-14: a new query waiting on the fallback shows Searching…, not the last answer's rows", async () => {
    // No payload settles, so every query goes to searchPlaysAction after the 120 ms debounce.
    await mount();
    await answerRefresh(0, NOT_OK);
    H.searchRows = [row("l1", "Love Song", 1), row("l2", "Lovely", 1)];
    island().onQuery("lo");
    render();
    await flush(150);
    console.log(`71356-14: "lo" answered: songs ${songs()}, hydrated ${hydrated()}, calls ${H.searchCalls}`);
    expect(H.searchCalls).toEqual(["lo"]);
    expect(songs().sort()).toEqual(["Love Song", "Lovely"]);
    expect(hydrated()).toBe("1");
    island().onQuery("lov");
    render();
    await flush(50);
    console.log(`71356-14: "lov" at 50 ms: songs ${songs()}, hydrated ${hydrated()}, calls ${H.searchCalls}`);
    expect(H.searchCalls).toEqual(["lo"]);
    expect(songs()).toEqual([]);
    expect(hydrated()).toBe("0");
    expect(texts()).toContain(copy("HM68"));
  });
});
