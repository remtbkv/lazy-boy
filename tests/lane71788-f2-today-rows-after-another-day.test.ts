// Lane 71788, finding 71783-F2: on a desktop, Today's rows were stale after a look at another day. A refresh that
// runs while another day (or All time) is on screen asks for no today rows (`want` null), yet moves the Today card;
// the click back on Today then showed den-home's cached rows from the last refresh that ran on Today, with no request,
// until the next song change or the 2-minute timer. The fix: a click that shows the newest day from that cache, after
// a refresh has moved the strip without its rows, forces one refresh once the selection has rendered.
//
// Harness: lane 70174's hook-slot renderer as tests/lane71490-71489-2-den-home-survivors.test.ts uses it on this line
// (DenHome called as a function, useState/useRef/useMemo/useEffect in call order, fake timers). Real: den-home.tsx and
// the pure modules it imports. Stubbed: the history server actions (refreshHistoryAction records its arguments and
// answers H.answer(args); dayTracksAction answers H.dayRows), the payload pair's fetches (both fail, so no history
// payload is in memory, as in the first seconds of a visit or after a failed load; with a payload the newest day is
// answered from the same cache, memory-rows.ts rowsFromMemory), the document, the now-playing provider, the toast,
// the metrics beacon and the child components that touch the browser.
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
    refreshes: [] as unknown[][],
    answer: (() => null) as (args: unknown[]) => unknown,
    dayRows: new Map<string, unknown[]>(),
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
  // Land 71758: converge's den-home reads each copy through PayloadCopy.
  PayloadCopy: class {
    read = async () => null;
    fetch = () => Promise.resolve(null);
  },
}));
// Land 71758: the real SearchPair runs the pair, as the port line's den-home ran it inline.
vi.mock("@/lib/search-pair", async (orig) => ({
  ...(await orig<typeof import("@/lib/search-pair")>()),
  SegmentHistory: class {
    setManifest() {
      return false;
    }
    async read() {
      return null;
    }
    fetch() {
      return Promise.resolve(null);
    }
  },
}));
vi.mock("@/app/(app)/history-actions", () => ({
  refreshHistoryAction: (...args: unknown[]) => {
    H.refreshes.push(args);
    return Promise.resolve(H.answer(args));
  },
  dayTracksAction: (day: string) =>
    H.dayRows.has(day) ? Promise.resolve(H.dayRows.get(day)) : Promise.reject(new Error("store down")),
  allTimePlaysAction: () => Promise.reject(new Error("store down")),
  dailyStatsAction: () => Promise.resolve([]),
  searchPlaysAction: () => Promise.resolve([]),
}));
vi.mock("@/app/(app)/home/day-cards", () => ({ DayCards: function DayCards() { return null; } }));
vi.mock("@/app/(app)/search-island", () => ({ SearchIsland: function SearchIsland() { return null; } }));
vi.mock("@/components/identity-track-menu", () => ({ IdentityTrackMenu: () => null }));

// ---- the world ----------------------------------------------------------------------------
const T0 = Date.parse("2026-12-10T17:00:00Z"); // noon Dec 10 in New York
const TODAY = "2026-12-10";
const YESTERDAY = "2026-12-09";
const row = (id: string, name: string, at: string) => ({
  id, name, artist: "Artist", uri: `spotify:track:${id}`, album: null, albumImage: null,
  durationMs: 200_000, plays: 1, lastPlayed: at, firstPlayed: at, source: "Mix",
});
const ALL = { plays: 10, durationMs: 2_000_000, since: "2026-01-01T00:00:00.000Z" };
/** The store as the server action reads it: today's rows, newest first. */
let todayRows = [row("t1", "Song One", "2026-12-10T16:00:00.000Z")];
const strip = () => [
  { day: TODAY, plays: todayRows.length, uniqueTracks: todayRows.length, durationMs: todayRows.length * 200_000 },
  { day: YESTERDAY, plays: 1, uniqueTracks: 1, durationMs: 200_000 },
];
/** refreshHistoryAction as the server answers it: rows only for the view asked for (`want`). */
const serverAnswer = (args: unknown[]) => {
  const want = args[0];
  const daily = strip();
  return {
    ok: true, added: 0, daily, allTime: ALL, newPlays: null,
    day: want === "latest" ? TODAY : null,
    tracks: want === "latest" ? [...todayRows] : null,
  };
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
  props = { daily: strip(), allTime: ALL, initialDay: TODAY, initialTracks: [...todayRows], manifest: null };
  DenHome = (await import("@/app/(app)/home/den-home")).DenHome as never;
  render();
  await flush();
}
async function becomeVisible() {
  for (const f of H.listeners.get("visibilitychange") ?? []) f();
  await flush();
}
const cards = () => named(tree, "DayCards")[0].props as { selected: string; onSelect: (d: string) => void };
async function click(day: string) {
  cards().onSelect(day);
  render();
  await flush();
}
/** The day list's titles, top to bottom. */
const shown = () => named(tree, "HoldTitle").map((e) => e.props.text as string);

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(T0);
  vi.resetModules();
  todayRows = [row("t1", "Song One", "2026-12-10T16:00:00.000Z")];
  Object.assign(H, {
    slots: [], i: 0, effects: [], dirty: false, refreshes: [], answer: serverAnswer,
    dayRows: new Map([[YESTERDAY, [row("y1", "Song Yesterday", "2026-12-09T20:00:00.000Z")]]]),
    listeners: new Map(),
  });
  vi.stubGlobal("fetch", async () => ({
    ok: false, status: 500, headers: { get: () => null }, text: async () => "",
  }));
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

describe("71783-F2: Today's rows after a look at another day (desktop)", () => {
  it("songs that finished while Yesterday was on screen are in Today's list when Today is clicked", async () => {
    await mount();
    await flush(50_000); // past the 4 s echo and the 45 s ambient gap
    expect(shown()).toEqual(["Song One"]);
    await click(YESTERDAY);
    expect(cards().selected).toBe(YESTERDAY);
    expect(shown()).toEqual(["Song Yesterday"]);

    // Three songs finish while Yesterday is read; the tab's refresh (here a return to it) moves the Today card.
    todayRows = [
      row("t4", "Song Four", "2026-12-10T16:40:00.000Z"),
      row("t3", "Song Three", "2026-12-10T16:30:00.000Z"),
      row("t2", "Song Two", "2026-12-10T16:20:00.000Z"),
      ...todayRows,
    ];
    const before = H.refreshes.length;
    await becomeVisible();
    expect(H.refreshes).toHaveLength(before + 1);
    expect(H.refreshes[before][0]).toBeNull(); // a pinned past day asks for no rows

    const atClick = H.refreshes.length;
    await click(TODAY);
    await flush();
    console.log(
      `71783-F2: Today after the click shows ${JSON.stringify(shown())}; refreshes after the click ` +
        `${JSON.stringify(H.refreshes.slice(atClick).map((a) => a[0]))}`,
    );
    expect(cards().selected).toBe(TODAY);
    expect(shown()).toHaveLength(4);
    expect(new Set(shown())).toEqual(new Set(["Song Four", "Song Three", "Song Two", "Song One"]));
    expect(H.refreshes.slice(atClick).map((a) => a[0])).toEqual(["latest"]);
  });

  it("(control) with no refresh since Today's rows came in, the click back on Today asks for nothing", async () => {
    await mount();
    await flush(50_000);
    await click(YESTERDAY);
    const atClick = H.refreshes.length;
    await click(TODAY);
    await flush();
    expect(shown()).toEqual(["Song One"]);
    expect(H.refreshes).toHaveLength(atClick);
  });
});
