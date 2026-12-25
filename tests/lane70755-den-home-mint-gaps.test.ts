// Lane 70755 (hand mutants over den-home.tsx's handoff mint since 6a49ed7f and d63d879d, at
// 533e7416): each case holds one line of finish() that a one-line mutant changed with the whole
// suite green. Expectations come from the comments: the gate over provisionalsRef (a song counts
// when it was CURRENT for at least 40% of its length; a run within 1.5 s of that bar mints a
// PENDING row), Provisional.runMs ("how long the song was current (handoff.ts handoffRun), the
// listened time the mint added to the day's card"), and handoff.ts judgeHandoff's "no-today".
// The harness below is lane 70174's (tests/lane70174-den-home-gaps.test.ts), copied unchanged except the helpers this file never calls, deleted for eslint (fc8f46b1).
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
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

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
/** Answer the i-th refreshHistoryAction call. */
async function answerRefresh(i: number, v: unknown) {
  H.refresh[i].resolve(v);
  await flush();
}
const NOT_OK = { ok: false };

// 71433-4: load the module graph once under its own timeout, so the first case's time is not spent on the cold transform.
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

// 120 s: on a loaded Mac a case can run past vitest's 15 s (lane 70691's note).
describe("70755: what the mint hands the card and the rows (den-home.tsx finish)", { timeout: 120_000 }, () => {
  const TODAY = [row("a1", "Song A"), row("a2", "Song A"), row("t1", "Song T")];
  const songA = (rows: Row[]) => rows.filter((r) => r.name === "Song A").reduce((n, r) => n + r.plays, 0);
  const verdicts = () => H.events.filter((e) => e.kind === "handoff").map((e) => e.meta.split("|")[0]);
  /** Answers on the bar at the given offsets from t0 (ms), each rendered at its own time. */
  async function bar(t0: number, steps: [number, unknown][]) {
    for (const [dt, a] of steps) {
      vi.setSystemTime(t0 + dt);
      H.playing = a;
      render();
    }
    await flush();
  }
  const paused = (a: ReturnType<typeof answer>) => ({ ...a, isPlaying: false });

  it("control: a song current for its whole length adds its length to today's card", async () => {
    H.playing = answer("a1", "Song A", 0);
    H.playingAt = T0;
    await mount(STRIP, T, TODAY);
    await answerRefresh(0, NOT_OK);
    await bar(T0, [[150 * S, answer("a1", "Song A", 150 * S)], [200 * S, answer("b1", "Song B", 0)]]);
    console.log(`control: card ${cards().daily[0].plays} plays ${cards().daily[0].durationMs} ms, verdicts ${verdicts()}`);
    expect(verdicts()).toEqual(["commit"]);
    expect(cards().daily[0]).toMatchObject({ plays: 11, durationMs: 1_800_000 + 200 * S });
  });

  it("N01: a pause inside the song adds at most the song's length, as the store's listened time does", async () => {
    // Song A (200 s) plays from the mount, pauses at 160 s for 45 s, resumes, and Song B takes
    // the bar 250 s after Song A started: current for 250 s, capped at 200 s (handoff.ts
    // handoffRun; skip-rule.ts listenedMs caps the store's run at the song the same way).
    H.playing = answer("a1", "Song A", 0);
    H.playingAt = T0;
    await mount(STRIP, T, TODAY);
    await answerRefresh(0, NOT_OK);
    await bar(T0, [
      [150 * S, answer("a1", "Song A", 150 * S)],
      [160 * S, paused(answer("a1", "Song A", 160 * S))],
      [205 * S, answer("a1", "Song A", 160 * S)],
      [250 * S, answer("b1", "Song B", 0)],
    ]);
    console.log(`N01: card ${cards().daily[0].plays} plays ${cards().daily[0].durationMs} ms, verdicts ${verdicts()}`);
    expect(verdicts()).toEqual(["commit"]);
    expect(cards().daily[0]).toMatchObject({ plays: 11, durationMs: 1_800_000 + 200 * S });
  });

  it("N02: the run ends when the next song started, not when Home saw the change", async () => {
    // Song B is first seen 12 s in, so Song A stopped being current at 188 s.
    H.playing = answer("a1", "Song A", 0);
    H.playingAt = T0;
    await mount(STRIP, T, TODAY);
    await answerRefresh(0, NOT_OK);
    await bar(T0, [[150 * S, answer("a1", "Song A", 150 * S)], [200 * S, answer("b1", "Song B", 12 * S)]]);
    console.log(`N02: card ${cards().daily[0].plays} plays ${cards().daily[0].durationMs} ms, verdicts ${verdicts()}`);
    expect(cards().daily[0]).toMatchObject({ plays: 11, durationMs: 1_800_000 + 188 * S });
  });

  it("N04: with no card for today yet, a finished song mints nothing on the strip's head day", async () => {
    // Dec 10 at noon, but the strip leads with Dec 9 (no play today yet). Lane 72755: the play opens
    // Today (it was the sync's alone); Dec 9's card still takes none of it.
    const strip = STRIP.slice(1);
    H.playing = answer("a1", "Song A", 0);
    H.playingAt = T0;
    await mount(strip, Y, [row("y1", "Song Y", 1, "2026-12-09T15:00:00.000Z")]);
    await answerRefresh(0, NOT_OK);
    await bar(T0, [[150 * S, answer("a1", "Song A", 150 * S)], [200 * S, answer("b1", "Song B", 0)]]);
    console.log(`N04: head ${cards().daily[0].day} ${cards().daily[0].plays} plays, rows ${tracks().map((r) => r.name)}, verdicts ${verdicts()}`);
    expect(verdicts()).toEqual(["commit"]);
    expect(cards().daily[0]).toMatchObject({ day: T, plays: 1, durationMs: 200 * S });
    expect(cards().daily[1]).toMatchObject({ day: Y, plays: 20, durationMs: 1_800_000 });
    expect(tracks().map((r) => r.name)).toEqual(["Song A"]);
  });

  it("N05 N06: a run within 1.5 s of the 40% bar mints a pending row; a full listen mints a plain one", async () => {
    // Song P (200 s, bar 80 s) is current for 80.5 s: pending. Then Song Q plays its whole length.
    H.playing = answer("p1", "Song P", 0);
    H.playingAt = T0;
    await mount(STRIP, T, TODAY);
    await answerRefresh(0, NOT_OK);
    await bar(T0, [[60 * S, answer("p1", "Song P", 60 * S)], [80_500, answer("q1", "Song Q", 0)]]);
    const p = tracks().find((r) => r.name === "Song P") as (Row & { pending?: boolean }) | undefined;
    console.log(`N05: card ${cards().daily[0].plays} plays ${cards().daily[0].durationMs} ms, Song P ${JSON.stringify(p && { plays: p.plays, pending: p.pending })}, verdicts ${verdicts()}`);
    expect(verdicts()).toEqual(["pending"]);
    expect(cards().daily[0]).toMatchObject({ plays: 11, durationMs: 1_800_000 + 80_500 });
    expect(p).toMatchObject({ plays: 1, pending: true });
    await bar(T0, [[230 * S, answer("q1", "Song Q", 150 * S)], [280_500, answer("r1", "Song R", 0)]]);
    const q = tracks().find((r) => r.name === "Song Q") as (Row & { pending?: boolean }) | undefined;
    console.log(`N06: Song Q ${JSON.stringify(q && { plays: q.plays, pending: q.pending })}, verdicts ${verdicts()}`);
    expect(verdicts()).toEqual(["pending", "commit"]);
    expect(q).toMatchObject({ plays: 1 });
    expect(q && "pending" in q).toBe(false);
  });

  it("N08 N10: once the store lists the play the provisional gives way, counted once, and stays gone", async () => {
    H.playing = answer("a1", "Song A", 0);
    H.playingAt = T0;
    await mount(STRIP, T, TODAY);
    await answerRefresh(0, NOT_OK);
    await bar(T0, [[150 * S, answer("a1", "Song A", 150 * S)], [200 * S, answer("b1", "Song B", 0)]]);
    expect(cards().daily[0]).toMatchObject({ plays: 11, durationMs: 1_800_000 + 200 * S });
    // The song change's refresh lands after the store listed Song A's play: 11 plays and 2,000 s
    // on the server's card, Song A 3 plays across its two rows.
    let k = H.refresh.length - 1;
    expect(H.refresh[k].args[0]).toBe("latest");
    const listed = [row("a1", "Song A", 2), row("a2", "Song A"), row("t1", "Song T")];
    const strip11 = [day(T, 11, 1_800_000 + 200 * S), ...STRIP.slice(1)];
    await answerRefresh(k, { ok: true, daily: strip11, allTime: ALL, day: T, tracks: listed });
    console.log(`N08: after the listed refresh: card ${cards().daily[0].plays} plays ${cards().daily[0].durationMs} ms, Song A ${songA(tracks())} (want 11, 2000000, 3)`);
    expect(cards().daily[0]).toMatchObject({ plays: 11, durationMs: 1_800_000 + 200 * S });
    expect(songA(tracks())).toBe(3);
    // Within the 5-minute TTL the store re-rules that play a skip (an out-of-order insert or a
    // duration arrival re-opens its verdict, db.ts): the next refresh shows the store's count.
    vi.setSystemTime(T0 + 260 * S);
    H.playing = answer("c1", "Song C", 0);
    render();
    await flush(5_000);
    k = H.refresh.length - 1;
    expect(H.refresh[k].args[0]).toBe("latest");
    await answerRefresh(k, { ok: true, daily: STRIP, allTime: ALL, day: T, tracks: TODAY });
    console.log(`N10: after the store dropped the play: card ${cards().daily[0].plays}, Song A ${songA(tracks())} (want 10, 2)`);
    expect(cards().daily[0]).toMatchObject({ plays: 10, durationMs: 1_800_000 });
    expect(songA(tracks())).toBe(2);
  });
});
