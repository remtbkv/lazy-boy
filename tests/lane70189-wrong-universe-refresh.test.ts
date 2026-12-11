// Lane 70189 (review of lane 70182, 6a49ed7, finding 70144-4). 6a49ed7 rewrote doRefresh's strip
// as `const strip = canReconcile ? bumpToday(r.daily, bump.remaining) : r.daily;`. The
// `canReconcile ?` guard is the wrong-universe rule (den-home's comment: reconciling against a
// response without today's rows "rendered server-count + N provisionals - over-counting for the
// whole TTL", audit 2026-08-19 T1.9). Dropped, the full suite at main passes. The case below
// mints Song A on today's view, moves to yesterday, and lets a refresh that does not carry
// today's rows (want null) land with a strip whose today card already counts the play. Green at
// main; red on the mutant (today's card 12 plays and the run twice).
// The harness below is lane 70174's (tests/lane70174-den-home-gaps.test.ts), copied unchanged.
// Lane 70174 (hand mutants over Home, den-home.tsx at 10067ca): the cases below each hold one
// behavior of DenHome that no test held, each one a mutant the full suite let through. Only
// buildEntries and scopeToDay were reached by a test before (lane 70148); everything inside the
// component (the day click, the refresh, the handoff mint, the search ranking) ran in no test.
// Lane 70324 landed the day click (finding 70174-1), the refresh and the strip's extend (70174-2)
// and the handoff mint and its reconcile (70174-3), plus a control that holds on every mutant.
// Lane 70325 landed the search cases (D14, D29-D33, finding 70174-4).
//
// The repo has no DOM test environment: components are called as functions with React's hooks
// stubbed (lane 70203's style). This file goes one step further, because DenHome's behavior lives
// in state that moves across renders: a small hook-slot renderer (useState with live setters,
// useRef, useMemo and deps-aware useEffect, one slot per call in call order, as React keeps them)
// re-renders until no state changes, and reads the view back off the elements DenHome returns
// (DayCards' props, SongResult/ArtistResult's props) and off the `tracks` state slot.
// Real: den-home.tsx, handoff.ts, optimistic-play.ts, home-recovery.ts, history-days.ts,
// day-strip.ts, budget/sync-interval.ts, han-fold.ts. Stubbed: the history server actions (no
// store), the search payload pair and its IndexedDB copy (no fetch), the now-playing provider
// (no Spotify), the toast, the metrics beacon, the child components.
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
  searchPlaysAction: () => Promise.resolve([]),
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
const minute = (isoStr: string) => Date.parse(isoStr) / 60000;

/** A history payload (history-days.ts shape) whose newest play is on T. */
const HIST = {
  images: [],
  albums: [],
  sources: ["Mix"],
  tracks: [
    ["Song T", "Artist", -1, -1, 200_000],
    ["Song Y", "Artist", -1, -1, 200_000],
  ],
  plays: [
    [0, minute("2026-12-10T15:00:00Z"), 0],
    [1, minute("2026-12-09T15:00:00Z"), 0],
  ],
};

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
const cards = () => named(tree, "DayCards")[0].props as {
  daily: { day: string; plays: number; durationMs: number }[];
  selected: string;
  onSelect: (d: string) => void;
  onExtend: (n: number) => Promise<boolean>;
};
const tracks = () => H.slots.find((s) => s.kind === "state" && s.init === props.initialTracks)!.v as Row[];
const island = () => named(tree, "SearchIsland")[0].props as {
  onQuery: (q: string) => void;
  onFocusChange: (f: boolean) => void;
  children: unknown;
};
const songs = () => named(tree, "SongResult").map((e) => (e.props.entry as { name: string }).name);
async function click(d: string) {
  cards().onSelect(d);
  render();
  await flush();
}
/** Answer the i-th refreshHistoryAction call. */
async function answerRefresh(i: number, v: unknown) {
  H.refresh[i].resolve(v);
  await flush();
}
/** Load the history payload as the pair would (its settle step). */
async function landHistory() {
  H.pair!.d.onSettle({ status: "memory", build: true, playsKnown: true, lib: null, hist: HIST }, HIST);
  render();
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

describe("70189: a refresh without today's rows leaves today's card as the server counts it", () => {
  async function playA() {
    H.playing = answer("a1", "Song A", 0);
    H.playingAt = T0;
    return async () => {
      vi.setSystemTime(T0 + 150 * S);
      H.playing = answer("a1", "Song A", 150 * S);
      render();
      vi.setSystemTime(T0 + 200 * S);
      H.playing = answer("b1", "Song B", 0);
      render();
      await flush();
    };
  }
  const TODAY = [row("a1", "Song A"), row("a2", "Song A"), row("t1", "Song T")];

  it("mint on today, move to yesterday, a want-null refresh lands with the play listed: 11 plays, the run once", async () => {
    H.days.set(Y, [row("y1", "Song Y")]);
    const next = await playA();
    await mount(STRIP, T, TODAY);
    await answerRefresh(0, NOT_OK);
    await next();
    expect(cards().daily[0].plays).toBe(11);
    expect(cards().daily[0].durationMs).toBe(1_800_000 + 200 * S);
    await click(Y);
    // A forced refresh from here (the song change's 4 s echo or a later song change) asks want null.
    vi.setSystemTime(T0 + 260 * S);
    H.playing = answer("c1", "Song C", 0);
    render();
    await flush(5_000);
    const calls = H.refresh.map((c) => c.args[0]);
    console.log(`70189: refresh wants after the move = ${JSON.stringify(calls)}`);
    // The last-started refresh is the one doRefresh lets land (refreshRun: last-started wins).
    const k = H.refresh.length - 1;
    expect(H.refresh[k].args[0]).toBe(null);
    // The store has listed Song A's play: today's card counts it, and its run.
    const listed = [day(T, 11, 1_800_000 + 200 * S), ...STRIP.slice(1)];
    await answerRefresh(k, { ok: true, daily: listed, allTime: ALL, day: null, tracks: null });
    console.log(`70189: today's card = ${cards().daily[0].plays} plays ${cards().daily[0].durationMs} ms (want 11, 2000000)`);
    expect(cards().selected).toBe(Y);
    expect(cards().daily[0].plays).toBe(11);
    expect(cards().daily[0].durationMs).toBe(1_800_000 + 200 * S);
  });
});
