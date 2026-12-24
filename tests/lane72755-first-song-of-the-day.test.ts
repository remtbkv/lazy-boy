// Lane 72755: the first song finished each day was not filed on Home when it ended (verdict "no-today": the day
// had no card yet), so it showed only once the sync brought it, minutes later, where every later song is filed the
// instant it ends. Known answers, the strip leading with yesterday (Dec 9, 20 plays), today Dec 10 in New York:
// - a song of 200 s ends: a Today card with 1 play and 200 s, selected, the one row under it, verdict "commit",
//   yesterday's card and rows untouched;
// - a refresh that still leads with yesterday keeps that card at 1 play; one that lists the play shows 1 play, not
//   2; the store listing it beside an earlier play of the day shows the store's 2;
// - the refresh the song change itself sent, under way when the card opened, still lands;
// - the second song goes on the same card (2 plays); a play the store never lists goes with the card after 10 min;
// - a song that started before midnight opens nothing: it is yesterday's (play-day.ts), left to the sync, and the
//   next song, started after midnight, opens the new day;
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

describe("72755: the first song finished each day", { timeout: 120_000 }, () => {
  const OLD = STRIP.slice(1); // yesterday leads
  const Y_ROWS = [row("y1", "Song Y", 20, "2026-12-09T20:00:00.000Z")];
  const verdicts = () => H.events.filter((e) => e.kind === "handoff").map((e) => e.meta.split("|")[0]);
  const strip = () => cards().daily.map((d) => [d.day, d.plays]);
  const names = () => tracks().map((r) => [r.name, r.plays]);
  const last = () => H.refresh.length - 1;
  const latest = (daily: unknown[], d: string | null, rows: Row[] | null) => ({ ok: true, daily, allTime: ALL, day: d, tracks: rows });
  /** `id` plays its 200 s from `t0` (its first look), watched at 150 s; then `next` takes the bar. */
  async function playThrough(id: string, t0: number, next: string) {
    vi.setSystemTime(t0 + 150 * S);
    H.playing = answer(id, `Song ${id}`, 150 * S);
    render();
    vi.setSystemTime(t0 + 200 * S);
    H.playing = answer(next, `Song ${next}`, 0);
    render();
    await flush();
  }
  async function open(daily = OLD, initialDay = Y, rows = Y_ROWS) {
    H.playing = answer("A", "Song A", 0);
    await mount(daily, initialDay, rows);
    await answerRefresh(0, NOT_OK);
  }

  it("is filed at once under a new Today card, and yesterday's card is left alone", async () => {
    await open();
    await playThrough("A", T0, "B");
    expect(verdicts()).toEqual(["commit"]);
    expect(cards().daily[0]).toEqual({ day: T, plays: 1, uniqueTracks: 1, durationMs: 200 * S });
    expect(strip().slice(1)).toEqual(OLD.map((d) => [d.day, d.plays]));
    expect(cards().selected).toBe(T);
    expect(names()).toEqual([["Song A", 1]]);
    H.days.set(Y, "fail");
    await click(Y);
    expect(names()).toEqual([["Song Y", 20]]);
    await click(T);
    expect(names()).toEqual([["Song A", 1]]);
  });

  it("a refresh before the store lists it keeps the card at 1; the listing leaves it at 1, not 2", async () => {
    await open();
    await playThrough("A", T0, "B");
    // The refresh the song change sent, before the card opened: still yesterday's strip.
    await answerRefresh(last(), latest(OLD, Y, Y_ROWS));
    expect(strip()[0]).toEqual([T, 1]);
    expect(cards().selected).toBe(T);
    expect(names()).toEqual([["Song A", 1]]);
    await flush(120_000); // the 2-minute refresh
    expect(H.refresh[last()].args[0]).toBe("latest");
    await answerRefresh(last(), latest(OLD, Y, Y_ROWS));
    expect(strip().slice(0, 2)).toEqual([[T, 1], [Y, 20]]);
    expect(names()).toEqual([["Song A", 1]]);
    await flush(120_000);
    await answerRefresh(last(), latest([day(T, 1, 200 * S), ...OLD], T, [row("A", "Song A")]));
    expect(cards().daily[0]).toEqual({ day: T, plays: 1, uniqueTracks: 1, durationMs: 200 * S });
    expect(names()).toEqual([["Song A", 1]]);
    // Confirmed, so the next answer without a change adds nothing either.
    await flush(120_000);
    await answerRefresh(last(), latest([day(T, 1, 200 * S), ...OLD], T, [row("A", "Song A")]));
    expect(strip()[0]).toEqual([T, 1]);
  });

  it("the song change's own refresh lands though the card opened while it was under way", async () => {
    await open();
    await playThrough("A", T0, "B");
    // A song played on the phone this morning, which this tab never saw, is in the answer; Song A is not yet.
    await answerRefresh(last(), latest([day(T, 1, 180 * S), ...OLD], T, [row("P", "Song P")]));
    expect(cards().daily[0]).toMatchObject({ day: T, plays: 2, durationMs: 380 * S });
    expect(names()).toEqual([["Song A", 1], ["Song P", 1]]);
    expect(cards().selected).toBe(T);
  });

  it("the second song goes on the same card", async () => {
    await open();
    await playThrough("A", T0, "B");
    await playThrough("B", T0 + 200 * S, "A");
    expect(cards().daily[0]).toMatchObject({ day: T, plays: 2, durationMs: 400 * S });
    expect(strip()).toHaveLength(OLD.length + 1);
    expect(names()).toEqual([["Song B", 1], ["Song A", 1]]);
    await answerRefresh(last(), latest(OLD, Y, Y_ROWS));
    expect(cards().daily[0]).toEqual({ day: T, plays: 2, uniqueTracks: 2, durationMs: 400 * S });
  });

  it("a play the store never lists goes after 10 minutes, and its card with it", async () => {
    await open();
    await playThrough("A", T0, "B");
    H.playing = answer("B", "Song B", 0);
    for (let k = 0; k < 6; k++) {
      await flush(120_000);
      await answerRefresh(last(), latest(OLD, Y, Y_ROWS));
    }
    expect(strip()).toEqual(OLD.map((d) => [d.day, d.plays]));
    expect(cards().selected).toBe(Y);
    expect(names()).toEqual([["Song Y", 20]]);
  });

  it("started before midnight: yesterday's, left to the sync; the next song opens the new day", async () => {
    const t0 = Date.parse("2026-12-11T04:58:00Z"); // 11:58 PM Dec 10 in New York
    const D11 = "2026-12-11";
    vi.setSystemTime(t0);
    H.playingAt = t0;
    await open(STRIP, T, [row("t1", "Song T")]);
    await playThrough("A", t0, "B"); // ends 12:01:20 AM
    expect(verdicts()).toEqual(["no-today"]);
    expect(strip()).toEqual(STRIP.map((d) => [d.day, d.plays]));
    expect(cards().selected).toBe(T);
    await playThrough("B", t0 + 200 * S, "C");
    expect(verdicts()).toEqual(["no-today", "commit"]);
    expect(strip().slice(0, 2)).toEqual([[D11, 1], [T, 10]]);
    expect(names()).toEqual([["Song B", 1]]);
    // The sync lists Song A under the day it started.
    await answerRefresh(last(), latest([day(T, 11), ...STRIP.slice(1)], T, [row("A", "Song A"), row("t1", "Song T")]));
    expect(strip().slice(0, 2)).toEqual([[D11, 1], [T, 11]]);
    expect(cards().selected).toBe(D11);
    expect(names()).toEqual([["Song B", 1]]);
  });

  it("another day on screen: nothing is filed; an opened card stays while another day is looked at", async () => {
    H.days.set(B, [row("b1", "Song Old")]);
    await open();
    await click(B);
    await playThrough("A", T0, "B");
    expect(verdicts()).toEqual(["no-today"]);
    expect(strip()).toEqual(OLD.map((d) => [d.day, d.plays]));
    expect(cards().selected).toBe(B);
    await click(Y);
    await playThrough("B", T0 + 200 * S, "C");
    expect(strip()[0]).toEqual([T, 1]);
    await click(B);
    await flush(120_000);
    expect(H.refresh[last()].args[0]).toBe(null);
    await answerRefresh(last(), latest(OLD, null, null));
    expect(strip()[0]).toEqual([T, 1]);
    expect(cards().selected).toBe(B);
    await click(T);
    expect(names()).toEqual([["Song B", 1]]);
  });

  it("a search scoped to the opened day goes to All time when that card goes, and ends on yesterday (lane 72760)", async () => {
    const search = async (q: string) => {
      (named(tree, "SearchIsland")[0].props.onQuery as (q: string) => void)(q);
      render();
      await flush();
    };
    H.allTimeRows = [row("t1", "Song T")];
    await open();
    await playThrough("A", T0, "B");
    await search("song");
    await click(T);
    expect(cards().selected).toBe(T);
    for (let k = 0; k < 6; k++) {
      await flush(120_000);
      await answerRefresh(last(), latest(OLD, null, null));
    }
    expect(strip()[0]).toEqual([Y, 20]);
    expect(cards().selected).toBe("all");
    await search("");
    expect(cards().selected).toBe(Y);
    expect(names()).toEqual([["Song Y", 20]]);
  });

  it("a new user's first song opens Today on an empty strip, and it outlives an empty answer", async () => {
    await open([], T, []);
    await playThrough("A", T0, "B");
    expect(strip()).toEqual([[T, 1]]);
    expect(names()).toEqual([["Song A", 1]]);
    await answerRefresh(last(), latest([], null, null));
    expect(strip()).toEqual([[T, 1]]);
    expect(names()).toEqual([["Song A", 1]]);
    // Never listed: the card and its row both go.
    for (let k = 0; k < 6; k++) {
      await flush(120_000);
      await answerRefresh(last(), latest([], null, null));
    }
    expect(strip()).toEqual([]);
    expect(names()).toEqual([]);
  });

  it("an idle user's old day keeps its card and rows through an empty answer", async () => {
    const OLDEST = "2026-11-01"; // past the refresh's window
    H.playing = null;
    await mount([day(OLDEST, 3)], OLDEST, [row("o1", "Song O", 3)]);
    await answerRefresh(0, latest([], null, null));
    expect(strip()).toEqual([[OLDEST, 3]]);
    expect(names()).toEqual([["Song O", 3]]);
  });

  it('"See all" keeps the opened card', async () => {
    H.allDaily = [...OLD, day("2026-12-01", 5)];
    await open();
    await playThrough("A", T0, "B");
    await cards().onExtend(100_000);
    render();
    expect(strip()).toEqual([[T, 1], ...OLD.map((d) => [d.day, d.plays]), ["2026-12-01", 5]]);
  });
});
