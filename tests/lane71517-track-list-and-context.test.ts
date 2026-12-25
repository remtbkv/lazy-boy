// Lane 71517, findings 71377-1, 71377-2 and 71377-5 (lane 71377's seeded random mutant sample of
// track-list.tsx and track-context-menu.tsx). Three behaviors a user sees were held by no test:
// - 71377-1: the playing row's button shows lucide's Pause and the "Pause" tip while the song plays,
//   Play and "Play" while it is paused (mutants 2 and 10 negate track-list.tsx's two ternaries; every
//   TrackList harness stubbed useNowPlaying with `playing: null`, so no row was ever current).
// - 71377-2: an open TrackContextMenu arms its dismiss listeners (mutant 17 drops
//   `useEffect(() => armMenuClosers(onClose), [onClose]);`), so a click elsewhere, a scroll or Escape
//   closes it.
// - 71377-5: a clipboard write that rejects shows "Couldn't copy link" (mutant 28 drops the .catch).
//
// Same harness as lane70231 (TrackList and TrackContextMenu called as functions with React's hooks
// stubbed; the repo has no DOM test environment), with lane8576's `window` (a plain EventTarget) and
// requestAnimationFrame as a 0 ms timer. useEffect collects its callbacks so a test can run them.
// Real: track-list.tsx, track-context-menu.tsx, hover-tip.tsx (only its element type is read).
// Stubbed: the server actions, the toast, useNowPlaying, `window`, rAF, `navigator`.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Pause, Play } from "lucide-react";
import { copy } from "./copy-text";

const state = vi.hoisted(() => ({
  si: 0,
  seed: {} as Record<number, unknown>,
  effects: [] as (() => void | (() => void))[],
  errors: [] as unknown[],
  successes: [] as unknown[],
  playing: null as null | { track: { id: string }; isPlaying: boolean },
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
      return [val, () => {}];
    },
    useMemo: (fn: () => unknown) => fn(),
    useCallback: (fn: unknown) => fn,
    useSyncExternalStore: () => false,
  };
});
vi.mock("@/lib/toast", () => ({
  toast: { success: (m: unknown) => state.successes.push(m), error: (m: unknown) => state.errors.push(m) },
}));
vi.mock("@/components/user-context", () => ({ useUid: () => "u71517" }));
vi.mock("@/components/now-playing-context", () => ({
  useNowPlaying: () => ({
    playing: state.playing,
    playOptimistic: () => {},
    refresh: () => {},
    toggle: async () => ({ ok: true }),
  }),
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

const { TrackContextMenu } = await import("@/components/track-context-menu");
const { TrackList } = await import("@/components/track-list");
const { HoverTip } = await import("@/components/hover-tip");

type El = { type?: unknown; props?: Record<string, unknown> & { children?: unknown } };
function findAll(node: unknown, pred: (e: El) => boolean, out: El[] = []): El[] {
  if (!node || typeof node !== "object") return out;
  if (Array.isArray(node)) {
    for (const n of node) findAll(n, pred, out);
    return out;
  }
  const el = node as El;
  if (el.props && pred(el)) out.push(el);
  findAll(el.props?.children, pred, out);
  return out;
}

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
function list() {
  state.si = 0;
  state.seed = { 5: TRACKS };
  return TrackList({ tracks: TRACKS, duplicatePositions: [], playlistId: "p1" });
}
// The playing row's control: its HoverTip, the button inside it and the button's icon.
function control(el: unknown) {
  const tips = findAll(el, (e) => e.type === HoverTip);
  const buttons = tips.flatMap((t) => findAll(t, (e) => e.type === "button"));
  const icons = buttons.flatMap((b) => findAll(b.props!.children, (e) => e.type === Pause || e.type === Play));
  return { tips, buttons, icons };
}

function menu(onClose: () => void, props: Record<string, unknown> = {}) {
  state.si = 0;
  state.seed = {};
  state.effects = [];
  return TrackContextMenu({ track: TRACKS[1], x: 10, y: 10, onClose, ...props });
}
const tick = (ms = 10) => new Promise((r) => setTimeout(r, ms));

let win: EventTarget;
beforeEach(() => {
  state.errors = [];
  state.successes = [];
  state.effects = [];
  state.playing = null;
  win = Object.assign(new EventTarget(), {
    getSelection: () => null,
    matchMedia: () => ({ matches: false }),
    innerWidth: 1000,
    innerHeight: 800,
  });
  vi.stubGlobal("window", win);
  vi.stubGlobal("requestAnimationFrame", (cb: () => void) => setTimeout(cb, 0));
  vi.stubGlobal("cancelAnimationFrame", (h: ReturnType<typeof setTimeout>) => clearTimeout(h));
});
afterEach(() => {
  vi.unstubAllGlobals();
});

describe("71377-1: the playing row's Play/Pause icon and tip", () => {
  it("control: with nothing playing no row shows the control", () => {
    expect(control(list()).tips).toHaveLength(0);
  });

  it("mutants 2 and 10: a playing song's row shows Pause, its tip and label read Pause", () => {
    state.playing = { track: { id: "b" }, isPlaying: true };
    const c = control(list());
    expect(c.tips).toHaveLength(1);
    expect(c.tips[0].props!.label).toBe(copy("PD15"));
    expect(c.buttons).toHaveLength(1);
    expect(c.buttons[0].props!["aria-label"]).toBe(copy("PD15"));
    expect(c.icons.map((i) => i.type)).toEqual([Pause]);
  });

  it("mutants 2 and 10: a paused song's row shows Play, its tip and label read Play", () => {
    state.playing = { track: { id: "b" }, isPlaying: false };
    const c = control(list());
    expect(c.tips).toHaveLength(1);
    expect(c.tips[0].props!.label).toBe(copy("PD14"));
    expect(c.buttons[0].props!["aria-label"]).toBe(copy("PD14"));
    expect(c.icons.map((i) => i.type)).toEqual([Play]);
  });
});

describe("71377-2: an open track menu arms its dismiss listeners", () => {
  it("mutant 17: a click elsewhere after the opening frame closes it once", async () => {
    let closed = 0;
    menu(() => void closed++);
    for (const e of state.effects) e();
    await tick();
    win.dispatchEvent(new Event("click"));
    expect(closed).toBe(1);
  });

  it("mutant 17: Escape closes it, another key does not", async () => {
    let closed = 0;
    menu(() => void closed++);
    for (const e of state.effects) e();
    await tick();
    win.dispatchEvent(Object.assign(new Event("keydown"), { key: "a" }));
    expect(closed).toBe(0);
    win.dispatchEvent(Object.assign(new Event("keydown"), { key: "Escape" }));
    expect(closed).toBe(1);
  });

  it("control: the effect's cleanup disarms the listeners", async () => {
    let closed = 0;
    menu(() => void closed++);
    const cleanups = state.effects.map((e) => e());
    await tick();
    for (const c of cleanups) if (typeof c === "function") c();
    win.dispatchEvent(new Event("click"));
    expect(closed).toBe(0);
  });
});

describe("71377-5: Share's toasts", () => {
  const share = (el: unknown) => findAll(el, (e) => e.props?.label === copy("SH39"))[0];

  it("mutant 28: a clipboard write that rejects shows Couldn't copy link and closes the menu", async () => {
    vi.stubGlobal("navigator", { clipboard: { writeText: () => Promise.reject(new Error("denied")) } });
    let closed = 0;
    const item = share(menu(() => void closed++));
    expect(item).toBeDefined();
    (item.props!.onClick as () => void)();
    await tick();
    expect(state.errors).toEqual([copy("SH41")]);
    expect(state.successes).toEqual([]);
    expect(closed).toBe(1);
  });

  it("control: a write that lands copies the track's link and shows Link copied", async () => {
    const written: string[] = [];
    vi.stubGlobal("navigator", {
      clipboard: { writeText: async (s: string) => void written.push(s) },
    });
    (share(menu(() => {})).props!.onClick as () => void)();
    await tick();
    expect(written).toEqual(["https://open.spotify.com/track/b"]);
    expect(state.successes).toEqual([copy("SH40")]);
    expect(state.errors).toEqual([]);
  });
});
