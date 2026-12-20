// Lane 71788, finding 71783-F7: a play ruled skipped after a delta delivered it stayed in memory for the visit. The
// refresh's delta carries a play while its verdict is NULL (pending); a later sync rules it skipped; the next delta, for
// minutes >= the held head, no longer lists it, and the patch only ever added plays, so the phone's day list (and
// search) kept a row the Today card no longer counted. The fix: a delta shorter than DELTA_ROWS is every real play at
// minutes >= since, so patchHistoryPayload(hist, delta, since) drops a held real play there that the delta does not
// list; den-home passes `since` only when the delta is that short and the payload is the one `since` came from.
//
// The first describe runs the pure patch (lane 71783's known answer, out/ka/s5-skipped-play-stays.ts, as a test). The
// second runs den-home under tests/lane71788-f3-failed-history-refetch.test.ts's harness (lane 70174's hook-slot
// renderer, segments on the page; the phone's per-play day list is read from DenHome's own rows).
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
    segFetches: 0,
    segAnswers: [] as unknown[],
    manifest: "" as string,
    libBody: null as unknown,
    refreshes: [] as unknown[][],
    answer: (() => null) as () => unknown,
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
    fetch = () => Promise.resolve(H.libBody);
  },
}));
// Land 71758: the real SearchPair runs the pair, as the port line's den-home ran it inline.
vi.mock("@/lib/search-pair", async (orig) => ({
  ...(await orig<typeof import("@/lib/search-pair")>()),
  SegmentHistory: class {
    constructor(d: { manifest: unknown }) {
      H.manifest = JSON.stringify(d.manifest);
    }
    setManifest(m: unknown) {
      const moved = JSON.stringify(m) !== H.manifest;
      H.manifest = JSON.stringify(m);
      return moved;
    }
    async read() {
      return null;
    }
    fetch() {
      H.segFetches++;
      return Promise.resolve(H.segAnswers.shift() ?? null);
    }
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
const minute = (isoStr: string) => Date.parse(isoStr) / 60000;
const row = (id: string, name: string) => ({
  id, name, artist: "Artist", uri: `spotify:track:${id}`, album: null, albumImage: null,
  durationMs: 200_000, plays: 1, lastPlayed: "2026-12-10T15:00:00.000Z",
  firstPlayed: "2026-12-10T15:00:00.000Z", source: "Mix",
});
const STRIP = [{ day: T, plays: 1, uniqueTracks: 1, durationMs: 200_000 }];
const ALL = { plays: 1, durationMs: 200_000, since: "2026-01-01T00:00:00.000Z" };
const MANIFEST = { epoch: "0", segments: [["2026-12", 3, 1], ["2026-11", 2, 4]] };
const LIB = { images: [], albums: [], playlists: ["P"], tracks: [["Song Played", "Artist", -1, -1, [0]]] };
const HEAD = minute("2026-12-10T15:00:00Z");
/** The history the mount's segments merge to: one play of "Song Played" at 15:00. */
const HIST = {
  images: [], albums: [], sources: ["Mix"],
  tracks: [["Song Played", "Artist", -1, -1, 200_000]],
  plays: [[0, HEAD, 0]],
};
const answer = (extra: Record<string, unknown> = {}) => ({
  ok: true, added: 0, daily: STRIP, allTime: ALL, day: null, tracks: null, newPlays: null, ...extra,
});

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
  props = { daily: STRIP, allTime: ALL, initialDay: T, initialTracks: [row("t1", "Song Played")], manifest: MANIFEST };
  DenHome = (await import("@/app/(app)/home/den-home")).DenHome as never;
  render();
  await flush();
}
/** The `since` minute each refresh told the server. */
const sinces = () => H.refreshes.map((a) => a[2]);

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(T0);
  vi.resetModules();
  Object.assign(H, {
    slots: [], i: 0, effects: [], dirty: false, refreshes: [], answer: () => answer(), segFetches: 0,
    segAnswers: [], manifest: "", libBody: LIB, listeners: new Map(),
  });
  vi.stubGlobal("fetch", async (url: string) => {
    const body = url.includes("/api/search/library") ? H.libBody : null;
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
  vi.stubGlobal("IntersectionObserver", class { observe() {} disconnect() {} });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

// ---- the pure patch ------------------------------------------------------------------------
type Shape = import("@/lib/history-patch").HistoryPayloadShape;
type Row = import("@/lib/history-patch").NewPlayRow;
const delta = (name: string, at: string, listenedMs: number | null): Row => ({
  name, artist: "Artist", album: null, albumImage: null, durationMs: 200_000, lastPlayed: at, source: null, listenedMs,
});
const W_AT = "2026-12-10T15:00:00Z";
const X_AT = "2026-12-10T15:10:00Z";
const Y_AT = "2026-12-10T15:14:00Z";
const startHist = (): Shape => ({
  images: [], albums: [], sources: [], tracks: [["W", "Artist", -1, -1, 200_000]],
  plays: [[0, minute(W_AT), -1, 0, 200]],
});
const names = (h: Shape) => h.plays.map(([t]) => h.tracks[t][0]);

describe("71783-F7: patchHistoryPayload with the minute its delta covers", () => {
  it("lane 71783's known answer: X, delivered pending, is gone once a short delta from its minute lists only Y", async () => {
    const { patchHistoryPayload } = await import("@/lib/history-patch");
    // Refresh 1 (since = W's minute): X ended at 15:10 after 45 s of 200 s, stored pending.
    let h = patchHistoryPayload(startHist(), [delta("X", X_AT, null), delta("W", W_AT, 200_000)], minute(W_AT));
    expect(names(h)).toEqual(["X", "W"]);
    // Refresh 2 (since = X's minute, the held head): that sync ruled X skipped; Y ended at 15:14.
    h = patchHistoryPayload(h, [delta("Y", Y_AT, null)], minute(X_AT));
    console.log(`71783-F7 pure: plays after refresh 2 ${JSON.stringify(names(h))}`);
    expect(names(h)).toEqual(["Y", "W"]);
  });

  it("(control) a held play the delta re-delivers at the boundary minute stays, and once only", async () => {
    const { patchHistoryPayload } = await import("@/lib/history-patch");
    let h = patchHistoryPayload(startHist(), [delta("X", X_AT, null), delta("W", W_AT, 200_000)], minute(W_AT));
    h = patchHistoryPayload(h, [delta("Y", Y_AT, null), delta("X", X_AT, 200_000)], minute(X_AT));
    expect(names(h)).toEqual(["Y", "X", "W"]);
  });

  it("(control) without the covered minute (a delta cut at DELTA_ROWS) nothing held is dropped", async () => {
    const { patchHistoryPayload } = await import("@/lib/history-patch");
    let h = patchHistoryPayload(startHist(), [delta("X", X_AT, null), delta("W", W_AT, 200_000)], minute(W_AT));
    h = patchHistoryPayload(h, [delta("Y", Y_AT, null)]);
    expect(names(h)).toEqual(["Y", "X", "W"]);
  });

  it("an unlisted real play at or past the covered minute is dropped; a catalog play never is, nor one below it", async () => {
    const { patchHistoryPayload } = await import("@/lib/history-patch");
    const h: Shape = {
      ...startHist(),
      tracks: [["W", "Artist", -1, -1, 200_000], ["C", "Artist", -1, -1, 200_000]],
      plays: [[0, minute(W_AT), -1, 0, 200], [1, minute("2026-05-30T00:00:00Z"), -1, 1]],
    };
    const out = patchHistoryPayload(h, [delta("Y", Y_AT, null)], minute("2026-05-01T00:00:00Z"));
    expect(names(out)).toEqual(["Y", "C"]);
    const kept = patchHistoryPayload(h, [delta("Y", Y_AT, null)], minute(X_AT));
    expect(names(kept)).toEqual(["Y", "W", "C"]);
  });
});

// ---- den-home --------------------------------------------------------------------------------
/** A delta row as refreshHistoryAction sends it (searchHistory("") rows, listened_ms included). */
const deltaRow = (id: string, name: string, at: string, listenedMs: number | null) => ({
  ...row(id, name), lastPlayed: at, firstPlayed: at, listenedMs,
});
const island = () => named(tree, "SearchIsland")[0].props as { onQuery: (q: string) => void };
async function type(q: string) {
  island().onQuery(q);
  render();
  await flush(200);
}
/** The search rows on screen, by name, with how many plays each carries. */
const results = () =>
  named(tree, "SongResult").map((e) => {
    const p = e.props as { entry: { name: string; plays: unknown[] } };
    return { name: p.entry.name, plays: p.entry.plays.length };
  });

describe("71783-F7: den-home drops a play the store ruled skipped after a delta delivered it", () => {
  it("search loses X's play once the next short delta, from X's minute, no longer lists it", async () => {
    H.segAnswers = [HIST]; // one play of "Song Played" at 15:00
    // Refresh 1 (the mount's, since 15:00): X ended at 15:10, stored pending, so the delta carries it, and the boundary
    // minute's play again (the server's `>=`).
    H.answer = () =>
      answer({
        newPlays: [
          deltaRow("x1", "Song X", "2026-12-10T15:10:00.000Z", null),
          deltaRow("t1", "Song Played", "2026-12-10T15:00:00.000Z", 200_000),
        ],
      });
    await mount();
    await flush(1_000);
    expect(sinces()[0]).toBe(HEAD);
    // Refresh 2 (the 2-minute timer; converge has no 4 s echo, lane 71734 R6): the sync ruled X skipped; Y ended at
    // 15:14.
    H.answer = () => answer({ newPlays: [deltaRow("y1", "Song Y", "2026-12-10T15:14:00.000Z", null)] });
    await flush(120_000);
    expect(sinces().at(-1)).toBe(minute("2026-12-10T15:10:00Z"));
    H.answer = () => answer();
    await type("song");
    console.log(`71783-F7 den-home: search "song" after refresh 2 ${JSON.stringify(results())}`);
    expect(results()).toContainEqual({ name: "Song Y", plays: 1 });
    expect(results().find((r) => r.name === "Song X")?.plays ?? 0).toBe(0);
  });
});
