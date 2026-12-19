// Lane 71644, findings 71377-3, 71377-4 and 71377-6 (lane 71377's seeded random mutant sample of
// track-list.tsx and track-context-menu.tsx). Three sets of listeners were held by no test:
// - 71377-3: TrackList's outside-press clearer of the row selection (track-list.tsx:65-74). Mutant 3
//   drops `document.addEventListener("pointerdown", onDown);` (a press on empty space leaves the row
//   wash on); mutant 14 drops the guard's `return;` (pressing a menu item clears the wash on the row
//   the menu acts on, against docs/CONVENTIONS.md "so the row a context menu acts on stays marked").
// - 71377-4: the open menu's own right-click handler (track-context-menu.tsx:145-148). Mutant 25 drops
//   `e.preventDefault();` (the browser's native menu opens over ours); mutant 18 drops
//   `e.stopPropagation();` (the right-click reaches the window contextmenu closer and closes the menu).
// - 71377-6: armMenuClosers' resize listener and its disarm (track-context-menu.tsx:24-46). Mutant 16
//   drops the resize listener; mutants 24, 26, 23 and 30 drop the disarm's cancelAnimationFrame and
//   its contextmenu, scroll and keydown removals.
//
// Same harness as lane70231 (TrackList and TrackContextMenu called as functions with React's hooks
// stubbed; the repo has no DOM test environment): useState answers a seeded value per call index and
// records each setter call as [index, value]. useEffect collects its callbacks so a test can run them
// (as lane71517 does). armMenuClosers runs with lane8576's stubs: `window` a plain EventTarget and
// requestAnimationFrame a 0 ms timer. For TrackList, `document` is a plain EventTarget and `Element` a
// stub class whose closest() answers a set match. Real: track-list.tsx, track-context-menu.tsx.
// Stubbed: the server actions, the toast, useNowPlaying, `window`, `document`, `Element`, rAF.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  si: 0,
  seed: {} as Record<number, unknown>,
  sets: [] as [number, unknown][],
  effects: [] as (() => void | (() => void))[],
}));

vi.mock("react", async (orig) => {
  const real = await orig<typeof import("react")>();
  return {
    ...real,
    useTransition: () => [false, (fn: () => Promise<void>) => void fn()],
    useEffect: (fn: () => void | (() => void)) => {
      state.effects.push(fn);
    },
    useLayoutEffect: () => {},
    useRef: (v: unknown) => ({ current: v }),
    useState: (v: unknown) => {
      const i = state.si++;
      const val = i in state.seed ? state.seed[i] : typeof v === "function" ? (v as () => unknown)() : v;
      return [val, (n: unknown) => void state.sets.push([i, n])];
    },
    useMemo: (fn: () => unknown) => fn(),
    useCallback: (fn: unknown) => fn,
    useSyncExternalStore: () => false,
  };
});
vi.mock("@/lib/toast", () => ({ toast: { success: () => {}, error: () => {} } }));
vi.mock("@/components/user-context", () => ({ useUid: () => "u71644" }));
vi.mock("@/components/now-playing-context", () => ({
  useNowPlaying: () => ({ playing: null, playOptimistic: () => {}, refresh: () => {}, toggle: async () => ({ ok: true }) }),
}));
vi.mock("@/app/(app)/actions", () => {
  const ok = async () => ({ ok: true });
  return {
    addToQueueAction: ok,
    playFromPlaylistAction: ok,
    playTrackAction: ok,
    removeFromPlaylistAction: ok,
    saveToLikedAction: ok,
    playPlaylistTrackAction: ok,
    trackMenuAction: ok,
  };
});

const { TrackContextMenu, armMenuClosers } = await import("@/components/track-context-menu");
const { TrackList } = await import("@/components/track-list");

const T = (id: string, title: string) => ({
  id,
  uri: `spotify:track:${id}`,
  title,
  artist: "Artist",
  album: "Album",
  albumImage: null,
  durationMs: 1000,
});
const TRACKS = [T("a", "Alpha"), T("b", "Bravo")];

// TrackList's useState order: sort 0, dir 1, menu 2, selRow 3, removed 4, prevTracks 5.
const SEL = 3;
function list() {
  state.si = 0;
  state.seed = { 3: "b-1", 5: TRACKS };
  state.sets = [];
  state.effects = [];
  return TrackList({ tracks: TRACKS, duplicatePositions: [], playlistId: "p1" });
}
const setsOf = (i: number) => state.sets.filter(([k]) => k === i).map(([, v]) => v);

// A stand-in for a DOM element: closest() records the selector it was asked and answers `match`.
class StubElement {
  asked: string[] = [];
  constructor(private match: boolean) {}
  closest(sel: string) {
    this.asked.push(sel);
    return this.match ? this : null;
  }
}
// A pointerdown on `document` whose target is `target`. A Node EventTarget sets the target to
// itself on dispatch; an own `target` property stands in for a press that bubbled up from `target`.
function pressOn(doc: EventTarget, target?: unknown) {
  const ev = new Event("pointerdown");
  if (target !== undefined) Object.defineProperty(ev, "target", { value: target });
  doc.dispatchEvent(ev);
}

const tick = (ms = 10) => new Promise((r) => setTimeout(r, ms));

let win: EventTarget;
let doc: EventTarget;
beforeEach(() => {
  state.effects = [];
  state.sets = [];
  win = Object.assign(new EventTarget(), {
    getSelection: () => null,
    matchMedia: () => ({ matches: true }),
    innerWidth: 1000,
    innerHeight: 800,
  });
  doc = new EventTarget();
  vi.stubGlobal("window", win);
  vi.stubGlobal("document", doc);
  vi.stubGlobal("Element", StubElement);
  vi.stubGlobal("requestAnimationFrame", (cb: () => void) => setTimeout(cb, 0));
  vi.stubGlobal("cancelAnimationFrame", (h: ReturnType<typeof setTimeout>) => clearTimeout(h));
});
afterEach(() => {
  vi.unstubAllGlobals();
});

describe("71377-3: TrackList's outside-press clearer of the row selection", () => {
  it("mutant 3: a pointerdown on the page outside any element clears the selection", () => {
    list();
    expect(state.effects).toHaveLength(1);
    for (const e of state.effects) e();
    expect(setsOf(SEL)).toEqual([]);
    pressOn(doc);
    expect(setsOf(SEL)).toEqual([null]);
  });

  it("mutant 3: a pointerdown on an element outside the rows and menus clears the selection", () => {
    list();
    for (const e of state.effects) e();
    const outside = new StubElement(false);
    pressOn(doc, outside);
    expect(outside.asked).toEqual([".den-rowstate, [data-den-menu], [role='menu'], [role='dialog']"]);
    expect(setsOf(SEL)).toEqual([null]);
  });

  it("mutant 14: a pointerdown inside a row or the open menu keeps the selection", () => {
    list();
    for (const e of state.effects) e();
    const inMenu = new StubElement(true);
    pressOn(doc, inMenu);
    expect(inMenu.asked).toHaveLength(1);
    expect(setsOf(SEL)).toEqual([]);
  });

  it("control: the effect's cleanup removes the listener", () => {
    list();
    const cleanups = state.effects.map((e) => e());
    for (const c of cleanups) if (typeof c === "function") c();
    pressOn(doc);
    expect(setsOf(SEL)).toEqual([]);
  });
});

describe("71377-4: a right-click inside the open menu", () => {
  it("mutants 25 and 18: the menu's own contextmenu handler prevents the native menu and stops the event", () => {
    state.si = 0;
    state.seed = {};
    const el = TrackContextMenu({ track: TRACKS[1], x: 10, y: 10, onClose: () => {} }) as unknown as {
      props: { onContextMenu: (e: unknown) => void; "data-den-menu"?: unknown };
    };
    expect(el.props["data-den-menu"]).toBe(true);
    const ran: string[] = [];
    el.props.onContextMenu({
      preventDefault: () => void ran.push("preventDefault"),
      stopPropagation: () => void ran.push("stopPropagation"),
    });
    expect(ran).toEqual(["preventDefault", "stopPropagation"]);
  });
});

describe("71377-6: armMenuClosers' resize listener and its disarm", () => {
  const EVENTS = () => [
    new Event("click"),
    new Event("contextmenu"),
    new Event("scroll"),
    new Event("resize"),
    Object.assign(new Event("keydown"), { key: "Escape" }),
  ];
  // The close count after each of EVENTS, in order.
  function closesAfterEach(count: () => number): number[] {
    return EVENTS().map((ev) => {
      win.dispatchEvent(ev);
      return count();
    });
  }

  it("mutant 16: a window resize after the opening frame closes the menu once", async () => {
    let closed = 0;
    const disarm = armMenuClosers(() => void closed++);
    await tick();
    win.dispatchEvent(new Event("resize"));
    expect(closed).toBe(1);
    disarm();
  });

  it("control: each of click, contextmenu, scroll, resize and Escape closes an armed menu", async () => {
    let closed = 0;
    const disarm = armMenuClosers(() => void closed++);
    await tick();
    expect(closesAfterEach(() => closed)).toEqual([1, 2, 3, 4, 5]);
    disarm();
  });

  it("mutants 26, 23 and 30: after the disarm none of them closes it", async () => {
    let closed = 0;
    const disarm = armMenuClosers(() => void closed++);
    await tick();
    disarm();
    expect(closesAfterEach(() => closed)).toEqual([0, 0, 0, 0, 0]);
  });

  it("mutant 24: a disarm in the opening frame cancels the arming, so a later click closes nothing", async () => {
    let closed = 0;
    const disarm = armMenuClosers(() => void closed++);
    disarm();
    await tick();
    win.dispatchEvent(new Event("click"));
    expect(closed).toBe(0);
  });
});
