// Lane 72767, RULED.md B2: a 500 ms touch hold opens the song menu on the three rows whose
// onContextMenu opens it (Home's day rows, Home's search rows, the playlist page's rows). iOS Safari
// never sends contextmenu, so on an iPhone nothing opened the menu, a row's only link to Spotify.
// Held here: the hold opens it at the pressed point; a move past 10 px, a lift at 300 ms, a scroll or
// a second finger ends the press; a clipped title (HoldTitle's own hold) and a mouse never start it;
// and what the browser still sends for that hold (the click on lift, Android's contextmenu) neither
// closes the menu nor reaches the row, while the next press's own click goes through.
//
// Home's harness is lane 70174's as lane 71511 holds it (DenHome called as a function, React's hooks
// in slots), with `window` a plain EventTarget; the playlist rows run TrackList through the same
// hooks. Real: den-home.tsx, track-list.tsx, touch-hold.ts, armMenuClosers. Red with the rows'
// onPointerDown removed.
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
    hover: false,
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
vi.mock("@/app/(app)/actions", () => ({ playPlaylistTrackAction: async () => ({ ok: true }) }));
vi.mock("@/app/(app)/home/day-cards", () => ({ DayCards: function DayCards() { return null; } }));
vi.mock("@/app/(app)/search-island", () => ({ SearchIsland: function SearchIsland() { return null; } }));
vi.mock("@/components/identity-track-menu", () => ({ IdentityTrackMenu: () => null }));

// ---- the world ----------------------------------------------------------------------------
const T0 = Date.parse("2026-12-10T17:00:00Z"); // noon Dec 10 in New York
const T = "2026-12-10";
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
const STRIP = [day(T, 10)];
const ALL = { plays: 150, durationMs: 9_000_000, since: "2026-01-01T00:00:00.000Z" };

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
/** Answer the i-th refreshHistoryAction call. */
async function answerRefresh(i: number, v: unknown) {
  H.refresh[i].resolve(v);
  await flush();
}
const NOT_OK = { ok: false };

let win: EventTarget;
beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(T0);
  vi.resetModules();
  Object.assign(H, {
    slots: [], i: 0, effects: [], dirty: false, phone: false, hover: false, playing: null, playingAt: T0,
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
  win = Object.assign(new EventTarget(), { matchMedia: () => ({ matches: H.hover }), getSelection: () => null });
  vi.stubGlobal("window", win);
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


const NAME = "Song T";
const TRACK = { id: "t1", uri: "spotify:track:t1", title: NAME, artist: "Artist", album: "X", albumImage: null, durationMs: 1000 };
const elements = (t: unknown) => {
  const all: El[] = [];
  walk(t, all);
  return all;
};

type Case = {
  /** The row's props, from the last render. */
  row: () => Record<string, unknown>;
  /** Where the open menu sits, or null. */
  menu: () => { x: number; y: number } | null;
  /** The open menu's onClose. */
  close: () => void;
};
const ROWS: [string, () => Promise<Case>][] = [
  [
    "Home day row",
    async () => {
      H.phone = true;
      await mount();
      await answerRefresh(0, NOT_OK);
      return { row: () => elements(tree).find((e) => e.type === "tr" && e.props.onContextMenu)!.props, menu: homeMenu, close: homeClose };
    },
  ],
  [
    "Home search row",
    async () => {
      H.phone = true;
      await mount();
      await answerRefresh(0, NOT_OK);
      H.searchRows = [row("t1", NAME)];
      (named(tree, "SearchIsland")[0].props as { onQuery: (q: string) => void }).onQuery("so");
      render();
      await flush(150);
      const result = () => {
        const e = named(tree, "SongResult")[0];
        // SongResult holds one useState; its slot sits past DenHome's.
        const before = H.i;
        const out = (e.type as (p: unknown) => unknown)(e.props);
        H.i = before;
        return elements(out).find((x) => x.type === "button" && x.props.onContextMenu)!.props;
      };
      return { row: result, menu: homeMenu, close: homeClose };
    },
  ],
  [
    "playlist row",
    async () => {
      const { TrackList } = await import("@/components/track-list");
      const { TrackContextMenu } = await import("@/components/track-context-menu");
      const draw = () => {
        H.i = 0;
        return elements((TrackList as (p: unknown) => unknown)({ tracks: LIST, duplicatePositions: [], playlistId: "p1" }));
      };
      return {
        row: () => draw().find((e) => e.type === "div" && e.props.onContextMenu)!.props,
        menu: () => at(draw().find((e) => e.type === TrackContextMenu)),
        close: () => (draw().find((e) => e.type === TrackContextMenu)!.props.onClose as () => void)(),
      };
    },
  ],
];
const LIST = [TRACK];
const at = (e: El | undefined) => (e ? { x: e.props.x as number, y: e.props.y as number } : null);
const homeMenuEl = () => {
  render();
  return elements(tree).find((e) => e.props.name === NAME && "playedFrom" in e.props && "onClose" in e.props);
};
function homeMenu() {
  return at(homeMenuEl());
}
const homeClose = () => (homeMenuEl()!.props.onClose as () => void)();

// The row element: contains() answers for `inside`, the element a press or an event lands on.
const inside = (title: null | { scrollWidth: number; clientWidth: number } = null) => ({
  closest: (sel: string) => (sel === ".den-marquee" ? title : null),
});
let target = inside();
const rowEl = { contains: (n: unknown) => n === target };
function press(props: Record<string, unknown>, over: Record<string, unknown> = {}) {
  (props.onPointerDown as (e: unknown) => void)({
    pointerType: "touch",
    isPrimary: true,
    clientX: 120,
    clientY: 340,
    target,
    currentTarget: rowEl,
    ...over,
  });
}
/** Sends `type` through the window; whether anything stopped or prevented it. */
function send(type: string, over: Record<string, unknown> = {}) {
  const ev = new Event(type, { cancelable: true });
  for (const [k, v] of Object.entries({ target, ...over })) Object.defineProperty(ev, k, { value: v });
  win.dispatchEvent(ev);
  return ev.defaultPrevented;
}
const wait = (ms: number) => vi.advanceTimersByTimeAsync(ms);

// 120 s: on a loaded Mac a case can run past vitest's 15 s (lane 70691's note).
describe.each(ROWS)("72767 B2, %s", { timeout: 120_000 }, (_name, open) => {
  let c: Case;
  beforeEach(async () => {
    target = inside();
    c = await open();
  });

  it("a touch held 500 ms opens the menu at the pressed point, not before", async () => {
    press(c.row());
    await wait(499);
    expect(c.menu()).toBeNull();
    await wait(1);
    expect(c.menu()).toEqual({ x: 120, y: 340 });
  });

  it("a 12 px move first does not; a 9 px wobble still does", async () => {
    press(c.row());
    await wait(200);
    send("pointermove", { clientX: 120, clientY: 352 });
    await wait(1000);
    expect(c.menu()).toBeNull();
    press(c.row());
    send("pointermove", { clientX: 129, clientY: 340 });
    await wait(500);
    expect(c.menu()).toEqual({ x: 120, y: 340 });
  });

  it.each(["pointerup", "pointercancel", "scroll", "pointerdown", "contextmenu"])("%s at 300 ms ends the press", async (type) => {
    press(c.row());
    await wait(300);
    send(type);
    await wait(1000);
    expect(c.menu()).toBeNull();
  });

  it("a press on a clipped title does not; on a title that fits it does", async () => {
    target = inside({ scrollWidth: 300, clientWidth: 200 });
    press(c.row());
    await wait(1000);
    expect(c.menu()).toBeNull();
    target = inside({ scrollWidth: 200, clientWidth: 200 });
    press(c.row());
    await wait(500);
    expect(c.menu()).not.toBeNull();
  });

  it("a mouse press and a second finger do not", async () => {
    press(c.row(), { pointerType: "mouse" });
    press(c.row(), { isPrimary: false });
    await wait(1000);
    expect(c.menu()).toBeNull();
  });

  it("the row selects no text on a phone", () => {
    expect(String(c.row().className).split(/\s+/)).toContain("max-sm:select-none");
  });
});

describe("72767 B2, after the hold", { timeout: 120_000 }, () => {
  let closed: number;
  beforeEach(async () => {
    closed = 0;
    target = inside();
    const { holdOpensMenu } = await import("@/lib/touch-hold");
    const { armMenuClosers } = await import("@/components/track-context-menu");
    press({ onPointerDown: (e: never) => holdOpensMenu(e, () => void armMenuClosers(() => void closed++)) });
    await wait(500);
    await wait(20); // the closers arm on the next frame
  });

  it("the click as the finger lifts is swallowed, wherever it lands; the next one closes the menu", async () => {
    send("pointerup");
    expect(send("click", { target: {} })).toBe(true);
    expect(closed).toBe(0);
    send("pointerdown");
    // This one reaches the closers, which take it: a tap outside the menu only closes it (lane 72776).
    expect(send("click")).toBe(true);
    expect(closed).toBe(1);
  });

  it("a hold that sends no click does not cost the next tap its click", async () => {
    send("pointerup");
    await wait(2000);
    send("pointerdown");
    // This one reaches the closers, which take it: a tap outside the menu only closes it (lane 72776).
    expect(send("click")).toBe(true);
    expect(closed).toBe(1);
  });

  it("a contextmenu on the row is ignored for 700 ms, one elsewhere is not", async () => {
    expect(send("contextmenu")).toBe(true);
    expect(closed).toBe(0);
    expect(send("contextmenu", { target: {} })).toBe(false);
    expect(closed).toBe(1);
    await wait(700);
    expect(send("contextmenu")).toBe(false);
    expect(closed).toBe(2);
  });
});

// Lane 72776, the phone study's F1: without a mouse a tap opens the menu the hold opens (it did
// nothing), clear of the finger; with one a click selects, as before. Home's search rows keep
// tap = expand. Red with the rows' onClick put back to select alone.
describe.each(ROWS.filter(([name]) => name !== "Home search row"))("72776 F1, %s", { timeout: 120_000 }, (_name, open) => {
  let c: Case;
  beforeEach(async () => {
    target = inside();
    c = await open();
  });
  const tap = (over: Record<string, unknown> = {}) =>
    (c.row().onClick as (e: unknown) => void)({ clientX: 120, clientY: 340, target, currentTarget: rowEl, ...over });
  const selected = () => String(c.row().className).split(/\s+/).includes("den-rowsel");

  // The placed menu's rectangle against the finger, low on the screen too: the offset alone missed a
  // menu moved back up under it (review 72782, 1 and 5). 165x361 is a playlist's menu with two friends.
  it.each([40, 340, 480, 560, 700, 820])("a tap at y %i opens the menu clear of the finger, on the screen, and selects nothing", async (y) => {
    const { placeMenu } = await import("@/components/track-context-menu");
    Object.assign(window, { innerWidth: 390, innerHeight: 844 });
    for (const x of [20, 120, 250, 370]) {
      tap({ clientX: x, clientY: y });
      const at = c.menu()!;
      const { left, top } = placeMenu(at.x, at.y, 165, 361);
      expect({ x, clear: x < left || x > left + 165 || y < top || y > top + 361 }).toEqual({ x, clear: true });
      expect(Math.min(left, top, 390 - left - 165, 844 - top - 361)).toBeGreaterThanOrEqual(8);
      c.close();
    }
    expect(selected()).toBe(false);
  });

  it("a mouse click selects the row and opens no menu", () => {
    H.hover = true;
    tap();
    expect(c.menu()).toBeNull();
    expect(selected()).toBe(true);
  });

  it("a tap on a row while a menu is open only closes it", async () => {
    const { armMenuClosers } = await import("@/components/track-context-menu");
    tap();
    const disarm = armMenuClosers(c.close);
    await wait(20);
    // The closers sit on the window's capture phase, so a click they stop never reaches the row.
    if (!send("click", { target: {} })) tap({ clientY: 500 });
    disarm();
    expect(c.menu()).toBeNull();
  });
});

describe("72776 F8, the phone's All time list", { timeout: 120_000 }, () => {
  const line2 = () => {
    const p = elements(tree).find((e) => e.type === "p" && String(e.props.className).includes("sm:hidden"))!;
    const text = (n: unknown): string =>
      Array.isArray(n) ? n.map(text).join("") : n && typeof n === "object" && "props" in n ? text((n as El).props.children) : typeof n === "string" || typeof n === "number" ? String(n) : "";
    return text(p).replace(/\u00a0/g, " ");
  };

  it.each([[12, "12 plays · 2h ago"], [1, "1 play · 2h ago"]])("%i play(s): line 2 gives the count, a day's still names the playlist", async (plays, want) => {
    H.phone = true;
    H.allTimeRows = [row("t1", NAME, plays)];
    await mount();
    await answerRefresh(0, NOT_OK);
    expect(line2()).toMatch(/^Mix · /);
    (named(tree, "DayCards")[0].props as { onSelect: (d: string) => void }).onSelect("all");
    await flush();
    expect(line2()).toBe(want);
  });
});

describe("72776 F1, a cut-off title on Home", { timeout: 120_000 }, () => {
  // HoldTitle holds two refs and a third for the press it read; kept across its renders here.
  async function title(over: number) {
    H.phone = true;
    await mount();
    const e = named(tree, "HoldTitle")[0];
    const at = H.slots.length;
    H.i = at;
    const p = (e.type as (p: unknown) => unknown)(e.props) as El;
    H.slots[at].ref!.current = { scrollWidth: 200 + over, clientWidth: 200, style: { setProperty() {} }, dataset: {} };
    const on = p.props as Record<string, (e: unknown) => void>;
    return async (ms: number) => {
      let stopped = false;
      on.onTouchStart({});
      await wait(ms);
      on.onTouchEnd({});
      on.onClick({ stopPropagation: () => void (stopped = true) });
      return stopped;
    };
  }

  it("a hold that scrolled the title does not reach the row as a tap; the next tap does", async () => {
    const press = await title(100);
    expect(await press(900)).toBe(true);
    expect(await press(80)).toBe(false);
  });

  it("a title that fits passes every click on", async () => {
    const press = await title(0);
    expect(await press(900)).toBe(false);
  });
});
