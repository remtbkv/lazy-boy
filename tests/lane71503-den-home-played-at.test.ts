// Lane 71503 (findings 71356-1, 71356-4, 71356-5): three behaviors of DenHome a seeded mutant
// sample (lane 71356) found no test holding.
//   71356-1  PlayedAt's `if (!known)`: a played row reads its time ago, a row whose history did not
//            load says so (a dash until lane 72776) and never "Never played".
//   71356-4  extendDays answers true when the full strip loaded; DayCards advances its rung only on
//            a non-false answer (day-cards.tsx `if (ok !== false) setLevel(lvl + 1);`).
//   71356-5  the browser's stored copy is settled as (library, history): a stored library with no
//            stored history leaves playsKnown false until the network settles.
//
// Harness: lane 70174's (tests/lane70174-den-home-gaps.test.ts), cut to what these cases use. No DOM:
// DenHome is called as a function under a hook-slot renderer and the view is read off the elements
// it returns. One change to its stubs: the PayloadCopy stub answers read() from H.stored by the
// slot's kind ("library" or "history"), so the mount's stored-copy read can be given one half.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { timeAgo } from "@/lib/format";
import { iso } from "@/lib/history-days";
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
    allDaily: [] as unknown[],
    stored: {} as Record<string, unknown>,
    pair: null as null | { d: { onSettle: (s: unknown, h: unknown) => void } },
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
  writeStored: async () => {},
  // The slot is the half's kind, so the PayloadCopy stub below can answer each half on its own.
  slotFor: (_uid: string, kind: string) => kind,
  historyOk: () => true,
  libraryOk: () => true,
  PayloadCopy: class {
    slot: string;
    constructor(_kv: unknown, slot: string) {
      this.slot = slot;
    }
    read = async () => H.stored[this.slot] ?? null;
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
  refreshHistoryAction: () => new Promise(() => {}),
  dayTracksAction: () => Promise.reject(new Error("store down")),
  allTimePlaysAction: () => Promise.reject(new Error("store down")),
  dailyStatsAction: () => Promise.resolve(H.allDaily),
  searchPlaysAction: () => Promise.resolve([]),
}));
vi.mock("@/app/(app)/home/day-cards", () => ({ DayCards: function DayCards() { return null; } }));
vi.mock("@/app/(app)/search-island", () => ({ SearchIsland: function SearchIsland() { return null; } }));
vi.mock("@/components/identity-track-menu", () => ({ IdentityTrackMenu: () => null }));

// ---- the world ----------------------------------------------------------------------------
const T0 = Date.parse("2026-12-10T17:00:00Z"); // noon Dec 10 in New York
const T = "2026-12-10";
const S = 1000;
const day = (d: string, plays: number) => ({ day: d, plays, uniqueTracks: plays, durationMs: 1_800_000 });
const STRIP = [day(T, 10), day("2026-12-09", 20), day("2026-12-08", 30)];
const FULL = [...STRIP, day("2026-12-07", 40), day("2026-12-06", 50), day("2026-12-05", 60)];
const ALL = { plays: 150, durationMs: 9_000_000, since: "2026-01-01T00:00:00.000Z" };
const minute = (isoStr: string) => Date.parse(isoStr) / 60000;
const row = (id: string, name: string) => ({
  id, name, artist: "Artist", uri: `spotify:track:${id}`, album: null, albumImage: null,
  durationMs: 200 * S, plays: 1, lastPlayed: "2026-12-10T15:00:00.000Z", firstPlayed: "2026-12-10T15:00:00.000Z",
  source: "Mix",
});

/** A library payload: "Love Me" (played, in SHIST) and "Lovely" (never played). */
const LIB = {
  images: [],
  albums: [],
  playlists: ["P"],
  tracks: [
    ["Love Me", "Artist", -1, -1, [0]],
    ["Lovely", "Artist", -1, -1, [0]],
  ],
};
const PLAYED = minute("2026-12-09T15:00:00Z");
const SHIST = {
  images: [],
  albums: [],
  sources: ["Mix"],
  tracks: [["Love Me", "Artist", -1, -1, 0]],
  plays: [[0, PLAYED, 0]],
};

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
let props: { daily: unknown[]; allTime: unknown; initialDay: string; initialTracks: unknown[] };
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
const cards = () => named(tree, "DayCards")[0].props as {
  daily: { day: string; plays: number }[];
  onExtend: (n: number) => Promise<boolean>;
};
const island = () => named(tree, "SearchIsland")[0].props as { onQuery: (q: string) => void };
async function type(q: string) {
  island().onQuery(q);
  render();
  await flush();
}
const songResults = () => named(tree, "SongResult");
const result = (name: string) => songResults().find((e) => (e.props.entry as { name: string }).name === name)!;

/** Calls the SongResult element as a function with `over` merged into its props, then calls the
 *  PlayedAt element it returns, and gives back the text PlayedAt renders. */
function playedAtText(el: El, over: Record<string, unknown> = {}): string {
  const rendered = (el.type as (p: unknown) => unknown)({ ...el.props, ...over });
  const pa = named(rendered, "PlayedAt");
  expect(pa.length).toBe(1);
  const out = (pa[0].type as (p: unknown) => El)(pa[0].props);
  const c = out.props.children;
  return Array.isArray(c) ? c.join("") : String(c);
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(T0);
  vi.resetModules();
  Object.assign(H, {
    slots: [], i: 0, effects: [], dirty: false, allDaily: FULL, stored: {}, pair: null, listeners: new Map(),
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

// The words, not a dash with a tooltip: a phone shows no tooltip (lane 72776).
const UNKNOWN = copy("HM86");

describe("71356-1: a search row's played-at slot (den-home.tsx PlayedAt, through SongResult)", () => {
  async function withSet() {
    await mount();
    H.pair!.d.onSettle({ status: "memory", build: true, playsKnown: true, lib: LIB, hist: SHIST }, SHIST);
    render();
    await flush();
    await type("love");
  }

  it("a played song reads its time ago when plays are known, and that the history did not load when they are not", async () => {
    await withSet();
    const el = result("Love Me");
    const known = playedAtText(el, { playsKnown: true });
    const unknown = playedAtText(el, { playsKnown: false });
    const want = timeAgo(iso(PLAYED));
    console.log(`71356-1: Love Me known=${JSON.stringify(known)} unknown=${JSON.stringify(unknown)} (want ${JSON.stringify(want)}, ${JSON.stringify(UNKNOWN)})`);
    expect(want).toBe(copy("SH46", { n: 1 }));
    expect(known).toBe(want);
    expect(unknown).toBe(UNKNOWN);
  });

  it("a never-played song reads \"Never played\" only when plays are known", async () => {
    await withSet();
    const el = result("Lovely");
    expect(playedAtText(el, { playsKnown: true })).toBe(copy("HM75"));
    expect(playedAtText(el, { playsKnown: false })).toBe(UNKNOWN);
  });
});

describe("71356-4: the strip's extend answer (den-home.tsx extendDays)", () => {
  it("resolves true when the full strip loaded, and the strip shows the requested days", async () => {
    await mount();
    const ok = await cards().onExtend(5);
    await flush();
    console.log(`71356-4: onExtend(5) with ${FULL.length} days loaded = ${ok}, strip = ${cards().daily.length} days`);
    expect(ok).toBe(true);
    expect(cards().daily.map((d) => d.day)).toEqual(FULL.slice(0, 5).map((d) => d.day));
  });

  it("resolves true for onExtend(28) with the full strip non-empty", async () => {
    await mount();
    await expect(cards().onExtend(28)).resolves.toBe(true);
  });

  it("control: resolves false when the full strip is empty", async () => {
    H.allDaily = [];
    await mount();
    await expect(cards().onExtend(28)).resolves.toBe(false);
  });
});

describe("71356-5: the browser's stored copy on mount (den-home.tsx settlePayloads(l, h))", () => {
  it("a stored library with no stored history leaves plays unknown: rows say the history did not load, not \"Never played\"", async () => {
    H.stored = { library: LIB };
    await mount();
    await type("love");
    const rows = songResults();
    const flags = rows.map((e) => e.props.playsKnown);
    const texts = rows.map((e) => playedAtText(e));
    console.log(`71356-5: stored library only: songs=${rows.map((e) => (e.props.entry as { name: string }).name)} playsKnown=${flags} text=${JSON.stringify(texts)}`);
    expect(rows.length).toBe(2);
    expect(flags).toEqual([false, false]);
    expect(texts).toEqual([UNKNOWN, UNKNOWN]);
  });

  it("control: a stored library and history make plays known", async () => {
    H.stored = { library: LIB, history: SHIST };
    await mount();
    await type("love");
    const rows = songResults();
    expect(rows.map((e) => e.props.playsKnown)).toEqual([true, true]);
    expect(playedAtText(result("Love Me"))).toBe(timeAgo(iso(PLAYED)));
  });
});
