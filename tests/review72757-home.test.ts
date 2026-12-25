// Review 72757. Harness: lane 72755's, unchanged but for LB_SIDE=main, which loads main's den-home.
// - another day on screen, or a search: nothing is filed, as before, and an opened card stays through both;
// - an empty strip (a new user's first song) opens Today; "See all" keeps the opened card; a day opened by
//   nobody (an idle user's last one) keeps its rows through an empty answer (control).
// The harness is lane 70691's (tests/lane70691-den-home-provisional-gaps.test.ts), unchanged.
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
  DenHome = (process.env.LB_SIDE === "main" ? await import("@/app/(app)/home/den-home-main" as string) : await import("@/app/(app)/home/den-home")).DenHome as never;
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

describe("review 72757: Home", { timeout: 120_000 }, () => {
  const OLD = STRIP.slice(1);
  const Y_ROWS = [row("y1", "Song Y", 20, "2026-12-09T20:00:00.000Z")];
  const strip = () => cards().daily.map((d) => [d.day, d.plays]);
  const names = () => tracks().map((r) => [r.name, r.plays]);
  const verdicts = () => H.events.filter((e) => e.kind === "handoff").map((e) => e.meta.split("|")[0]);
  const last = () => H.refresh.length - 1;
  const latest = (daily: unknown[], d: string | null, rows: Row[] | null) => ({ ok: true, daily, allTime: ALL, day: d, tracks: rows });
  async function playThrough(id: string, t0: number, next: string) {
    vi.setSystemTime(t0 + 150 * S);
    H.playing = answer(id, `Song ${id}`, 150 * S);
    render();
    vi.setSystemTime(t0 + 200 * S);
    H.playing = answer(next, `Song ${next}`, 0);
    render();
    await flush();
  }
  async function open(daily: typeof OLD = OLD, initialDay = Y, rows = Y_ROWS) {
    H.playing = answer("A", "Song A", 0);
    await mount(daily, initialDay, rows);
    await answerRefresh(0, NOT_OK);
  }
  async function search(q: string) {
    (named(tree, "SearchIsland")[0].props.onQuery as (q: string) => void)(q);
    render();
    await flush();
  }
  /** A history of one song, "Song Y", played yesterday at 3 PM New York; `today` adds "Song A" today at 10 AM. */
  const hist = (today = false) => {
    const m = (iso: string) => Math.floor(Date.parse(iso) / 60000);
    const plays = [[0, m("2026-12-09T20:00:00Z"), -1, 0, 200]];
    if (today) plays.unshift([1, m("2026-12-10T15:00:00Z"), -1, 0, 200]);
    return { u: "ownerownerow", images: [], albums: [], sources: [], tracks: [["Song Y", "Artist", -1, -1, 200000], ["Song A", "Artist", -1, -1, 200000]], plays };
  };
  async function landHistory(h: unknown) {
    H.pair!.d.onSettle({ build: true, lib: null, hist: h, status: "memory", playsKnown: true }, h);
    render();
    await flush();
  }
  const text = () => {
    const out: string[] = [];
    const go = (n: unknown) => {
      if (Array.isArray(n)) n.forEach(go);
      else if (typeof n === "string" || typeof n === "number") out.push(String(n));
      else if (n && typeof n === "object" && "props" in n) go((n as El).props.children);
    };
    go(tree);
    return out.join(" ");
  };

  it("R1: a search scoped to yesterday keeps its scope when a song ends", async () => {
    await open();
    await landHistory(hist());
    await search("song");
    await click(Y); // narrows the results to yesterday
    expect(cards().selected).toBe(Y);
    const before = text();
    await playThrough("A", T0, "B");
    console.log("R1", cards().selected, "|", before.slice(0, 300), "|", text().slice(0, 300));
    expect(cards().selected).toBe(Y);
  });

  it("R2: a play never listed, expired while a search was up: clearing the search goes to a day the strip has", async () => {
    await open();
    await playThrough("A", T0, "B");
    if (process.env.LB_SIDE !== "main") expect(strip()[0]).toEqual([T, 1]);
    await search("song");
    for (let k = 0; k < 6; k++) {
      await flush(120_000);
      await answerRefresh(last(), latest(OLD, null, null));
    }
    await search("");
    await flush(120_000);
    await answerRefresh(last(), latest(OLD, H.refresh[last()].args[0] ? Y : null, H.refresh[last()].args[0] ? Y_ROWS : null));
    const t1 = Date.now();
    H.playing = answer("C", "Song C", 0); H.playingAt = t1; render(); await flush();
    await playThrough("C", t1, "D");
    console.log("R2", cards().selected, strip()[0], names(), "want", H.refresh.map((r) => r.args[0]).join(","), verdicts());
    expect(cards().daily.map((d) => d.day)).toContain(cards().selected);
  });

  it("R3: back after 17+ days, the first play never listed: the view returns to the card the strip still has", async () => {
    const OLDEST = "2026-11-01";
    await open([day(OLDEST, 3)], OLDEST, [row("o1", "Song O", 3)]);
    await playThrough("A", T0, "B");
    for (let k = 0; k < 6; k++) {
      await flush(120_000);
      await answerRefresh(last(), latest([], null, null));
    }
    console.log("R3", cards().selected, strip(), names());
    expect(strip()).toEqual([[OLDEST, 3]]);
    expect(cards().selected).toBe(OLDEST);
    expect(names()).toEqual([["Song O", 3]]);
  });

  it("R4: the payload already lists this song once today: the opened card counts the rows it shows", async () => {
    await open();
    await landHistory(hist(true));
    await playThrough("A", T0, "B");
    console.log("R4", strip()[0], names());
    expect(cards().daily[0].plays).toBe(tracks().reduce((n, r) => n + r.plays, 0));
  });
});
