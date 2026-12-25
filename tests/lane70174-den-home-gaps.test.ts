// Lane 70174 (hand mutants over Home, den-home.tsx at 10067ca): the cases below each hold one
// behavior of DenHome that no test held, each one a mutant the full suite let through. Only
// buildEntries and scopeToDay were reached by a test before (lane 70148); everything inside the
// component (the day click, the refresh, the handoff mint, the search ranking) ran in no test.
// Lane 70324 landed the day click (finding 70174-1), the refresh and the strip's extend (70174-2)
// and the handoff mint and its reconcile (70174-3), plus a control that holds on every mutant.
// Lane 70325 landed the search cases (D14, D29-D33, finding 70174-4).
// Lane 71317 landed lane 71255's K05, K06, K09, K11 and K12 (findings 71255-1 to 71255-5), with the perf probe and patchHistory stubs below.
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
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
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
    pair: null as null | { d: { onSettle: (s: unknown, h: unknown) => void; onStart: (libStarting: boolean) => void } },
    toasts: [] as string[],
    events: [] as { kind: string; meta: string }[],
    listeners: new Map<string, (() => void)[]>(),
    perf: false, // lane 71650 (71356-15): searchPerfEnabled's answer
    probes: [] as string[], // lane 71650 (71356-15): the index each startSearchProbe was handed
    probeQs: [] as string[], // lane 71317 (71255-5): the query each startSearchProbe was handed
    curHist: null as unknown,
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
vi.mock("@/lib/search-perf", () => ({
  searchPerfEnabled: () => H.perf,
  startSearchProbe: (q: string, index: string) => {
    H.probes.push(index);
    H.probeQs.push(q);
    return () => {};
  },
}));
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
    async patchHistory(fn: (h: unknown) => unknown) {
      if (!H.curHist) return null;
      const h = fn(H.curHist);
      if (!h) return null;
      H.curHist = h;
      return { lib: null, hist: h };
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
async function landHistory(hist: unknown = HIST) {
  H.pair!.d.onSettle({ status: "memory", build: true, playsKnown: true, lib: null, hist }, hist);
  render();
  await flush();
}
const NOT_OK = { ok: false };

// 71433-4: load the module graph once under its own timeout, so the first case's 15 s is not spent on the cold transform.
beforeAll(async () => {
  await import("@/app/(app)/home/den-home");
}, 120_000);

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(T0);
  vi.resetModules();
  Object.assign(H, {
    slots: [], i: 0, effects: [], dirty: false, phone: false, playing: null, playingAt: T0,
    refresh: [], dayCalls: [], days: new Map(), allTimeRows: "fail", dailyCalls: 0,
    allDaily: STRIP, held: null, refetches: 0, pair: null, toasts: [], events: [], listeners: new Map(),
    perf: false, probes: [], probeQs: [], curHist: null,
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

describe("70174: control (the mount, which no mutant below changes)", () => {
  it("mounts on today with the server's strip and rows, and asks for one refresh", async () => {
    const server = [row("t1", "Song T")];
    await mount(STRIP, T, server);
    expect(cards().selected).toBe(T);
    expect(cards().daily.map((d) => [d.day, d.plays])).toEqual(STRIP.map((d) => [d.day, d.plays]));
    expect(tracks()).toBe(server);
    expect(H.refresh.length).toBe(1);
  });
});

describe("70174: the day click (den-home.tsx select)", () => {
  it("D12: a failed click after a cache hit puts the highlight back on the cached day on screen", async () => {
    H.days.set(Y, [row("y1", "Song Y")]); // the warm of T's neighbour
    H.days.set(B, [row("b1", "Song B")]);
    H.days.set(Z, [row("z1", "Song Z")]);
    await mount();
    await click(B); // fetched, shown
    await click(T); // the cache (the server's rows for today)
    await click(C); // fails
    console.log(`D12: after B shown, T from cache, C failed: selected=${cards().selected} rows=${tracks().map((r) => r.name)}`);
    expect(tracks().map((r) => r.name)).toEqual(["Song T"]);
    expect(cards().selected).toBe(T);
    expect(H.toasts).toEqual([copy("HM63")]);
  });

  it("D11: a failed click after a day from memory puts the highlight back on that day", async () => {
    // All time answers from the payload since lane 71031 (70992-5), so the failing click is a
    // day at or past the payload's newest that no cache holds: Y, under a payload whose newest
    // play is on B (Y's warm on mount fails too, so Y is not cached).
    const histB = {
      ...HIST,
      tracks: [["Song B", "Artist", -1, -1, 200_000], ["Song Z", "Artist", -1, -1, 200_000]],
      plays: [
        [0, minute("2026-12-08T15:00:00Z"), 0],
        [1, minute("2026-12-07T15:00:00Z"), 0],
      ],
    };
    await mount();
    await landHistory(histB);
    await click(Z); // from the payload, no request
    await click(Y); // past the payload's newest: the day read fails
    console.log(`D11: after Z from memory, ${Y} failed: selected=${cards().selected} rows=${tracks().map((r) => r.name)}`);
    expect(H.dayCalls).toContain(Y);
    expect(H.dayCalls).not.toContain(Z);
    expect(tracks().map((r) => r.name)).toEqual(["Song Z"]);
    expect(cards().selected).toBe(Z);
    expect(H.toasts).toEqual([copy("HM63")]);
  });

  it("D11b: All time after the payload is grouped out of it, with no store read (lane 71031, 70992-5)", async () => {
    await mount(); // H.allTimeRows is "fail": a click that reached the store would restore T
    await landHistory();
    await click("all");
    console.log(`D11b: all after the payload: selected=${cards().selected} rows=${tracks().map((r) => r.name)}`);
    expect(cards().selected).toBe("all");
    expect(tracks().map((r) => r.name)).toEqual(["Song T", "Song Y"]);
    expect(H.toasts).toEqual([]);
  });

  // Lane 71243, finding 71226-1: den-home.tsx's two 71204-3 call sites (refreshWant in doRefresh,
  // shownRows under the table), which memory-rows.ts's own test does not reach.
  /** The song names the table renders, off the returned tree (one HoldTitle per row). */
  const tableRows = () => named(tree, "HoldTitle").map((e) => e.props.text as string);

  it("D11c: a refresh on All time after the payload asks the server for no rows (lane 71243, 71226-1)", async () => {
    await mount();
    await landHistory();
    await click("all");
    const before = H.refresh.length;
    await flush(125 * S); // the mount's song-change echo (4 s) and the interval tick (2 min)
    const wants = H.refresh.slice(before).map((c) => c.args[0]);
    console.log(`D11c: refreshes on All time after the payload ask for ${JSON.stringify(wants)}`);
    expect(wants.length).toBeGreaterThan(0);
    expect(wants.every((w) => w === null)).toBe(true);
  });

  it("D11d: server All time rows from before the payload give way to the payload's list (lane 71243, 71226-1)", async () => {
    const server = [row("s1", "Server Song", 9)];
    H.allTimeRows = server;
    await mount();
    await click("all"); // no payload yet: the store's list
    await flush(125 * S); // the interval tick asks for "all" while memory cannot answer All time
    const k = H.refresh.length - 1;
    expect(H.refresh[k].args[0]).toBe("all");
    await answerRefresh(k, { ok: true, daily: STRIP, allTime: ALL, day: "all", tracks: server });
    expect(tableRows()).toEqual(["Server Song"]);
    await landHistory();
    console.log(`D11d: after the payload: table=${tableRows()} tracks slot=${tracks().map((r) => r.name)}`);
    expect(cards().selected).toBe("all");
    expect(tableRows()).toEqual(["Song T", "Song Y"]);
  });

  it("D08: the payload's newest day comes from the server's rows, never the payload", async () => {
    const server = [row("t1", "Song T"), row("t2", "Song T2 (after the payload was built)")];
    H.days.set(Y, [row("y1", "Song Y")]);
    await mount(STRIP, T, server);
    await landHistory();
    await click(Y);
    await click(T);
    console.log(`D08: back on T: rows=${tracks().map((r) => r.name)}`);
    expect(tracks()).toBe(server);
  });

  it("D13: the day list stops dimming once the click's rows land", async () => {
    H.days.set(Y, [row("y1", "Song Y")]);
    H.days.set(B, [row("b1", "Song B")]);
    await mount();
    const dim = () => {
      const all: El[] = [];
      walk(tree, all);
      return all.some((e) => typeof e.props.className === "string" && e.props.className.includes("opacity-60"));
    };
    cards().onSelect(B);
    render();
    const during = dim();
    await flush();
    console.log(`D13: dimmed while loading=${during}, after=${dim()}`);
    expect(during).toBe(true);
    expect(dim()).toBe(false);
  });
});

describe("70174: the day strip's extend (den-home.tsx extendDays, loadAllDaily)", () => {
  // Since lane 71754 (71738 row 4) the mount no longer prefetches the whole daily set: the first
  // press reads it, and a press inside the minute reuses that read (lane 71758).
  it("D09: a press inside the minute reuses the first press's read", async () => {
    await mount();
    expect(H.dailyCalls).toBe(0);
    await cards().onExtend(28);
    await flush();
    expect(H.dailyCalls).toBe(1);
    await vi.advanceTimersByTimeAsync(10 * S);
    await cards().onExtend(56);
    await flush();
    console.log(`D09: dailyStatsAction calls after a second press 10 s in = ${H.dailyCalls} (want 1)`);
    expect(H.dailyCalls).toBe(1);
  });

  it("D10: the live head survives an older snapshot", async () => {
    H.allDaily = [day(T, 10), ...STRIP.slice(1)];
    await mount([day(T, 12), ...STRIP.slice(1)]);
    await cards().onExtend(28);
    await flush();
    console.log(`D10: today's card after extend = ${cards().daily[0].plays} (want 12)`);
    expect(cards().daily[0].plays).toBe(12);
  });
});

describe("70174: the refresh (den-home.tsx doRefresh and its triggers)", () => {
  it("D16 D17: on today the refresh asks for today's rows and sends the newest held minute", async () => {
    H.held = HIST;
    await mount();
    console.log(`D16/D17: first refresh args = ${JSON.stringify(H.refresh[0].args)}`);
    expect(H.refresh[0].args).toEqual(["latest", STRIP.length, HIST.plays[0][1]]);
  });

  it("D18: a refresh more than one delta behind refetches the history payload", async () => {
    await mount();
    await answerRefresh(0, { ok: false, historyBehind: true });
    expect(H.refetches).toBe(1);
  });

  it("D15: an ambient trigger inside 45 s of the last refresh is skipped", async () => {
    await mount();
    await answerRefresh(0, NOT_OK);
    await flush(4 * S); // no song-change echo since lane 71734 R6 (lane 71758)
    expect(H.refresh.length).toBe(1);
    await vi.advanceTimersByTimeAsync(6 * S);
    for (const fn of H.listeners.get("visibilitychange") ?? []) fn();
    await flush();
    console.log(`D15: refreshes after a tab return 10 s past the mount's refresh = ${H.refresh.length} (want 1)`);
    expect(H.refresh.length).toBe(1);
  });

  it("D28: a hidden tab's interval tick refreshes nothing", async () => {
    (document as unknown as { visibilityState: string }).visibilityState = "hidden";
    await mount();
    await flush(125 * S);
    console.log(`D28: refreshes on a hidden tab after 125 s = ${H.refresh.length} (want 0)`);
    expect(H.refresh.length).toBe(0);
  });

  it("D19: a refresh that lands after the user moved to another day leaves that day's rows", async () => {
    H.days.set(Y, [row("y1", "Song Y")]);
    await mount(); // the mount's refresh is in flight; Y is warmed
    await click(Y);
    await answerRefresh(0, { ok: true, daily: STRIP, allTime: ALL, day: T, tracks: [row("t1", "Song T", 2)] });
    console.log(`D19: rows on Y after today's refresh landed = ${tracks().map((r) => r.name)}`);
    expect(cards().selected).toBe(Y);
    expect(tracks().map((r) => r.name)).toEqual(["Song Y"]);
  });

  it("D23: the day rolling over while the tab is open moves the view onto the new day", async () => {
    const strip = STRIP.slice(1); // Y leads: the page was rendered before midnight
    await mount(strip, Y, [row("y1", "Song Y")]);
    await answerRefresh(0, {
      ok: true, daily: [day(T, 1), ...strip], allTime: ALL, day: T, tracks: [row("t1", "Song T")],
    });
    console.log(`D23: selected after the rollover refresh = ${cards().selected} (want ${T})`);
    expect(cards().selected).toBe(T);
  });
});

describe("70174: the handoff mint and its reconcile (den-home.tsx finish, doRefresh)", () => {
  /** Song A plays 200 s from the mount, observed at 150 s, then Song B takes the bar. */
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
  // Song A is on today's list under two track ids (a single and its album version, 8040-2).
  const TODAY = [row("a1", "Song A"), row("a2", "Song A"), row("t1", "Song T")];
  const songA = (rows: Row[]) => rows.filter((r) => r.name === "Song A").reduce((n, r) => n + r.plays, 0);

  it("D24 D27: a finished song on today's view lands on today's card with its run", async () => {
    const next = await playA();
    await mount(STRIP, T, TODAY);
    await answerRefresh(0, NOT_OK);
    await next();
    const verdicts = H.events.filter((e) => e.kind === "handoff").map((e) => e.meta.split("|")[0]);
    console.log(`D24/D27: card ${cards().daily[0].plays} plays ${cards().daily[0].durationMs} ms, Song A ${songA(tracks())}, verdicts ${verdicts}`);
    expect(cards().daily[0].plays).toBe(11);
    expect(cards().daily[0].durationMs).toBe(1_800_000 + 200 * S);
    expect(songA(tracks())).toBe(3);
  });

  it("D25: a song that finishes while a past day is on screen mints nothing", async () => {
    H.days.set(Y, [row("y1", "Song Y")]);
    const next = await playA();
    await mount(STRIP, T, TODAY);
    await answerRefresh(0, NOT_OK);
    await click(Y);
    await next();
    console.log(`D25: today's card with Y on screen = ${cards().daily[0].plays} (want 10)`);
    expect(cards().daily[0].plays).toBe(10);
  });

  it("D20 D21 D22 D26: a refresh before the store lists the play keeps it on the card and the rows", async () => {
    const next = await playA();
    await mount(STRIP, T, TODAY);
    await answerRefresh(0, NOT_OK);
    await next();
    // The song change's refresh: the store has not listed Song A's new play yet.
    const call = H.refresh.findIndex((c, k) => k > 0 && c.args[0] === "latest");
    await answerRefresh(call, { ok: true, daily: STRIP, allTime: ALL, day: T, tracks: TODAY });
    console.log(`D20/D21/D22/D26: after the unlisted refresh: card ${cards().daily[0].plays}, Song A ${songA(tracks())} (want 11, 3)`);
    expect(cards().daily[0].plays).toBe(11);
    expect(songA(tracks())).toBe(3);
  });
});

describe("70174: the search (den-home.tsx groups memo, the phone's scope)", () => {
  const LIB = {
    images: [],
    albums: [],
    playlists: ["P"],
    tracks: [
      ["Glove", "Artist", -1, -1, [0]],
      ["Lovely", "Artist", -1, -1, [0]],
      ["Love", "Artist", -1, -1, [0]],
    ],
  };
  // Two prefix hits, played on different days; a song played only on T; one at 10 PM Dec 8 local.
  const SHIST = {
    images: [],
    albums: [],
    sources: ["Mix"],
    tracks: [
      ["Love Song", "Artist", -1, -1, 0],
      ["Love Me", "Artist", -1, -1, 0],
      ["Night Drive", "Other", -1, -1, 0],
      ["Night Today", "Other", -1, -1, 0],
    ],
    plays: [
      [3, minute("2026-12-10T15:00:00Z"), 0],
      [1, minute("2026-12-09T15:00:00Z"), 0],
      [2, minute("2026-12-09T03:00:00Z"), 0],
      [0, minute("2026-12-08T15:00:00Z"), 0],
    ],
  };
  async function withSet() {
    await mount();
    H.pair!.d.onSettle({ status: "memory", build: true, playsKnown: true, lib: LIB, hist: SHIST }, SHIST);
    render();
    await flush();
  }
  async function type(q: string) {
    island().onQuery(q);
    render();
    await flush();
  }

  it("D33: an exact title ranks above a prefix, which ranks above a substring", async () => {
    await withSet();
    await type("love");
    console.log(`D33: songs for "love" = ${songs()}`);
    expect(songs().slice(0, 1)).toEqual(["Love"]);
    expect(songs().indexOf("Lovely")).toBeLessThan(songs().indexOf("Glove"));
  });

  it("D31: inside one rank the most recently played comes first", async () => {
    await withSet();
    await type("love");
    // Love Me (played Dec 9) and Love Song (Dec 8) share the prefix rank; Lovely was never played.
    console.log(`D31: songs for "love" = ${songs()}`);
    expect(songs()).toEqual(["Love", "Love Me", "Love Song", "Lovely", "Glove"]);
  });

  it("D32: an artist row's last play is the artist's newest", async () => {
    await withSet();
    await type("other");
    const btn = (() => {
      const all: El[] = [];
      walk(island().children, all);
      return all.find((e) => e.type === "button" && e.props.children === copy("HM67"))!;
    })();
    (btn.props.onClick as () => void)();
    render();
    await flush();
    const g = named(tree, "ArtistResult")[0].props.group as { last: number; plays: number };
    console.log(`D32: Other's last = ${g.last} (want ${minute("2026-12-10T15:00:00Z")}), plays ${g.plays}`);
    expect(g.last).toBe(minute("2026-12-10T15:00:00Z"));
  });

  it("D30: on desktop a picked past day does not narrow the search", async () => {
    H.days.set(B, [row("b1", "Song B")]);
    await withSet();
    await click(B);
    await type("night");
    console.log(`D30: desktop, ${B} picked, songs for "night" = ${songs()}`);
    expect(songs()).toEqual(["Night Today", "Night Drive"]);
  });

  it("D29 D14: on a phone a picked day scopes by the local day, and stays picked when search ends", async () => {
    H.phone = true;
    H.days.set(B, [row("b1", "Song B")]);
    H.allTimeRows = [row("t1", "Song T", 9)]; // search mode opens on All time
    await withSet();
    island().onFocusChange(true);
    render();
    await flush();
    expect(cards().selected).toBe("all");
    await type("night");
    await click(B);
    console.log(`D29: phone, ${B} picked, songs for "night" = ${songs()} (10 PM Dec 8 local = 03:00Z Dec 9)`);
    expect(songs()).toEqual(["Night Drive"]);
    await type("");
    island().onFocusChange(false);
    render();
    await flush();
    console.log(`D14: after leaving search the strip shows ${cards().selected} (want ${B})`);
    expect(cards().selected).toBe(B);
  });
});

// Lane 71650, finding 71356-12: the selected row's outside click (den-home.tsx selRow's pointerdown
// listener). A click elsewhere clears the row's wash; a click in a row, the context menu or a
// dialog keeps it, so the row a context menu acts on stays marked (CONVENTIONS.md). No test DOM:
// the target is an instance of a stub Element whose closest() answers `inside`.
describe("71650: the selected row's outside click (den-home.tsx selRow, 71356-12)", () => {
  const rowEls = () => {
    const all: El[] = [];
    walk(tree, all);
    return all.filter((e) => e.type === "tr" && String(e.props.className).includes("den-rowstate"));
  };
  const marked = () => rowEls().filter((e) => String(e.props.className).includes("den-rowsel")).length;
  let inside = false;
  const closestAsked: string[] = [];
  /** Mount on a pointer device, click the first row, and hand back a pointerdown on the page. */
  async function selectFirstRow() {
    vi.stubGlobal("window", { matchMedia: (q: string) => ({ matches: q === "(hover: hover)" }) });
    vi.stubGlobal(
      "Element",
      class {
        closest(sel: string) {
          closestAsked.push(sel);
          return inside ? {} : null;
        }
      },
    );
    await mount();
    (rowEls()[0].props.onClick as () => void)();
    render();
    expect(marked()).toBe(1);
    return (onRow: boolean) => {
      inside = onRow;
      const target = new (globalThis as unknown as { Element: new () => object }).Element();
      for (const fn of H.listeners.get("pointerdown") ?? []) (fn as (e: unknown) => void)({ target });
      render();
    };
  }
  beforeEach(() => {
    inside = false;
    closestAsked.length = 0;
  });

  it("a pointerdown outside every row and menu clears the selected row", async () => {
    const down = await selectFirstRow();
    down(false);
    console.log(`71356-12: marked rows after an outside pointerdown = ${marked()} (want 0)`);
    expect(closestAsked.length).toBe(1);
    expect(marked()).toBe(0);
  });

  it("a pointerdown on a .den-rowstate row (or the menu) keeps the selected row marked", async () => {
    const down = await selectFirstRow();
    down(true);
    console.log(`71356-12: marked rows after a pointerdown in a row = ${marked()} (want 1), closest(${closestAsked[0]})`);
    expect(closestAsked[0]).toContain(".den-rowstate");
    expect(marked()).toBe(1);
  });
});

// Lane 71650, finding 71356-15: the lb-perf readout's index label (den-home.tsx indexStatus). A
// library request starting turns "fallback" into "fetching"; a set built from the browser's copy
// stays "idb" until the network lands. Read off the index the next query's probe is handed.
describe("71650: the lb-perf index label when the library starts (den-home.tsx onStart, 71356-15)", () => {
  async function probeAfterStart(q: string) {
    H.pair!.d.onStart(true);
    island().onQuery(q);
    render();
    await flush();
    return H.probes.at(-1);
  }

  it("from fallback, a library request starting labels the next query fetching", async () => {
    H.perf = true;
    await mount();
    const got = await probeAfterStart("a");
    console.log(`71356-15: index after onStart(true) from fallback = ${got} (want fetching)`);
    expect(got).toBe("fetching");
  });

  it("from idb (only the stored copy built the set), a library request starting keeps idb", async () => {
    H.perf = true;
    await mount();
    H.pair!.d.onSettle({ status: "idb", build: true, playsKnown: true, lib: null, hist: HIST }, null);
    render();
    await flush();
    const got = await probeAfterStart("a");
    console.log(`71356-15: index after onStart(true) from idb = ${got} (want idb)`);
    expect(got).toBe("idb");
  });
});

// Lane 71255 (hand mutants of den-home.tsx since a714c3cd), landed by lane 71317: findings 71255-1 to
// 71255-5, each case a mutant the full suite let through.
describe("71255: den-home.tsx's All time wiring and search rows (hand mutants since a714c3cd)", () => {
  /** The song names the table renders, off the returned tree (one HoldTitle per row). */
  const tableRows = () => named(tree, "HoldTitle").map((e) => e.props.text as string);
  async function type(q: string) {
    island().onQuery(q);
    render();
    await flush();
  }

  it("K05: on today after the payload, a refresh still asks for today's rows (refreshWant's argument order, 71255-1)", async () => {
    await mount();
    await landHistory();
    const before = H.refresh.length;
    await flush(125 * S);
    const wants = H.refresh.slice(before).map((c) => c.args[0]);
    console.log(`K05: refreshes on today after the payload ask for ${JSON.stringify(wants)}`);
    expect(wants.length).toBeGreaterThan(0);
    expect(wants.every((w) => w === "latest")).toBe(true);
  });

  it("K06: a refresh while a query stands asks for no rows (the search owns its result set, 71255-2)", async () => {
    // On the phone, where a picked day stays picked under a query (COMMON.md:254-255), so the case
    // holds whether or not desktop typing moves to All time (open finding 70992-6).
    H.phone = true;
    await mount();
    await landHistory();
    island().onFocusChange(true);
    render();
    await flush();
    await type("song");
    await click(T);
    expect(cards().selected).toBe(T);
    const before = H.refresh.length;
    await flush(125 * S);
    const wants = H.refresh.slice(before).map((c) => c.args[0]);
    console.log(`K06: refreshes while searching on today ask for ${JSON.stringify(wants)}`);
    expect(wants.length).toBeGreaterThan(0);
    expect(wants.every((w) => w === null)).toBe(true);
  });

  it("K09: after the payload a picked day's table shows that day, not the All time list (71255-3)", async () => {
    await mount();
    await landHistory();
    await click(Y);
    console.log(`K09: ${Y} after the payload: table=${tableRows()}`);
    expect(tableRows()).toEqual(["Song Y"]);
    await click(T);
    expect(tableRows()).toEqual(["Song T"]);
  });

  it("K11: a refresh's new play reaches the All time table through the patched payload (71255-4)", async () => {
    H.curHist = HIST;
    await mount();
    await landHistory();
    await click("all");
    expect(tableRows()).toEqual(["Song T", "Song Y"]);
    await flush(125 * S);
    const k = H.refresh.length - 1;
    expect(H.refresh[k].args[0]).toBe(null);
    const played = row("n1", "Song N", 1, "2026-12-10T16:30:00.000Z");
    await answerRefresh(k, {
      ok: true, daily: STRIP, allTime: ALL, day: null, tracks: null, newPlays: [played], historyBehind: false,
    });
    console.log(`K11: All time after a patch: table=${tableRows()}`);
    expect(cards().selected).toBe("all");
    expect(tableRows()).toEqual(["Song N", "Song T", "Song Y"]);
  });

  it("K12: with the perf flag on, switching songs/artists restarts the probe for the same query (71255-5)", async () => {
    H.perf = true;
    await mount();
    await landHistory();
    await type("song");
    const btn = (() => {
      const all: El[] = [];
      walk(island().children, all);
      return all.find((e) => e.type === "button" && e.props.children === copy("HM67"))!;
    })();
    (btn.props.onClick as () => void)();
    render();
    await flush();
    console.log(`K12: probes started: ${JSON.stringify(H.probeQs)}`);
    expect(H.probeQs).toEqual(["song", "song"]);
  });
});
