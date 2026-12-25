// Lane 70229, findings 70208-2 and 70208-3 (lane 70208's hand-mutant pass over the track menus).
// track-context-menu.tsx had no test holding:
// - the optimistic Play (`playAndShow`): a successful Play hands `playOptimistic` the track's id and
//   duration, then calls `refresh()`, so the bar and the playing row show the song before the next
//   poll (70208-2: mutants M5 uri for id, M6 duration 0, M7 no refresh);
// - `run`'s `onClose()` (the menu closes after an action, M8), the Remove item's `onOk` that hides
//   the removed row (M11), and `PLAY_FROM_MAX = 3` (a fourth "Play from" row, M1) (70208-3).
// Ported from lane 70208's "M13 M5 M6 M7 M8 M10", "M17 M11" and "M1" cases, with controls that
// pass on each of those mutants.
//
// Same harness as lane7942/lane8576: the component is called as a function with React's hooks
// stubbed (the repo has no DOM test environment); useTransition's start runs the action and keeps
// its promise. Real: track-context-menu.tsx, np-change.ts, home-recovery.ts. Stubbed: the server
// actions (each call recorded), the toast, useNowPlaying, `window`.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { copy, like } from "./copy-text";

const state = vi.hoisted(() => ({
  transitions: [] as Promise<unknown>[],
  errors: [] as unknown[],
  successes: [] as unknown[],
  calls: [] as [string, ...unknown[]][],
  answers: {} as Record<string, unknown>,
  np: null as unknown,
}));

vi.mock("react", async (orig) => {
  const real = await orig<typeof import("react")>();
  return {
    ...real,
    useTransition: () => [
      false,
      (fn: () => Promise<void>) => {
        state.transitions.push(Promise.resolve().then(fn));
      },
    ],
    useEffect: () => {},
    useLayoutEffect: () => {},
    useRef: (v: unknown) => ({ current: v }),
    useState: (v: unknown) => [typeof v === "function" ? (v as () => unknown)() : v, () => {}],
  };
});
vi.mock("@/lib/toast", () => ({
  toast: {
    success: (m: unknown) => state.successes.push(m),
    error: (m: unknown) => state.errors.push(m),
    loading: () => {}, // lane 71792 (71787-12): the pending toast
  },
}));
vi.mock("@/components/user-context", () => ({ useUid: () => "u70229" }));
vi.mock("@/components/now-playing-context", () => ({ useNowPlaying: () => state.np }));
vi.mock("@/app/(app)/actions", () => {
  const rec =
    (name: string) =>
    async (...args: unknown[]) => {
      state.calls.push([name, ...args]);
      return state.answers[name] ?? { ok: true };
    };
  return {
    addToQueueAction: rec("addToQueue"),
    playFromPlaylistAction: rec("playFromPlaylist"),
    playTrackAction: rec("playTrack"),
    removeFromPlaylistAction: rec("removeFromPlaylist"),
    saveToLikedAction: rec("saveToLiked"),
  };
});

const { TrackContextMenu } = await import("@/components/track-context-menu");

type El = { props?: Record<string, unknown> & { children?: unknown } };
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
const byLabel = (node: unknown, label: string) => findAll(node, (e) => e.props?.label === label)[0] ?? null;
const labels = (node: unknown) =>
  findAll(node, (e) => typeof e.props?.label === "string" && "icon" in e.props!).map((e) => e.props!.label);
const flush = () => Promise.all(state.transitions).then(() => new Promise((r) => setTimeout(r, 10)));

const track = {
  id: "t1",
  uri: "spotify:track:t1",
  title: "Song",
  artist: "Artist",
  album: "Album",
  albumImage: null,
  durationMs: 200_000,
};
const npCalls: unknown[][] = [];

beforeEach(() => {
  state.transitions = [];
  state.errors = [];
  state.successes = [];
  state.calls = [];
  state.answers = {};
  npCalls.length = 0;
  state.np = {
    playing: null,
    playOptimistic: (...a: unknown[]) => void npCalls.push(["playOptimistic", ...a]),
    refresh: () => void npCalls.push(["refresh"]),
  };
  vi.stubGlobal("window", { getSelection: () => null, matchMedia: () => ({ matches: false }) });
});
afterEach(() => {
  vi.unstubAllGlobals();
});

function menu(props: Partial<Parameters<typeof TrackContextMenu>[0]> = {}) {
  let closed = 0;
  let removed = 0;
  const el = TrackContextMenu({
    track,
    x: 10,
    y: 10,
    onClose: () => void closed++,
    onRemoved: () => void removed++,
    ...props,
  });
  const click = async (label: string) => {
    const item = byLabel(el, label);
    if (!item) throw new Error(`no item ${label}`);
    (item.props!.onClick as () => void)();
    await flush();
  };
  return { el, click, closed: () => closed, removed: () => removed };
}

describe("track-context-menu.tsx: the optimistic Play, the close after an action, the removed row's hide", () => {
  it("M13 M5 M6 M7 M8 M10: Play now plays the track's uri, closes, toasts, and shows the song on the bar", async () => {
    const m = menu({ withPlay: true });
    await m.click(copy("SH21"));
    expect(state.calls).toEqual([["playTrack", "u70229", "spotify:track:t1"]]);
    expect(m.closed()).toBe(1);
    expect(state.successes).toEqual([copy("SH22", { title: "Song" })]);
    expect(state.errors).toEqual([]);
    expect(npCalls[0][0]).toBe("playOptimistic");
    expect((npCalls[0][1] as { id: string }).id).toBe("t1");
    expect(npCalls[0][2]).toBe(200_000);
    expect(npCalls.map((c) => c[0])).toContain("refresh");
  });

  it("control: a refused Play toasts the action's error and shows nothing on the bar", async () => {
    state.answers.playTrack = { ok: false, error: "No active device" };
    const m = menu({ withPlay: true });
    await m.click(copy("SH21"));
    expect(state.calls).toEqual([["playTrack", "u70229", "spotify:track:t1"]]);
    expect(state.errors).toEqual(["No active device"]);
    expect(state.successes).toEqual([]);
    expect(npCalls).toEqual([]);
  });

  it("M17 M11: Remove from playlist names the row's playlist position and hides the row on success", async () => {
    const m = menu({ removeFrom: { playlistId: "p1", position: 4 } });
    await m.click(copy("SH36"));
    expect(state.calls).toEqual([["removeFromPlaylist", "u70229", "p1", "spotify:track:t1", 4, undefined]]); // copies: lane 71790, 71785-3
    expect(m.removed()).toBe(1);
    expect(state.successes).toEqual([copy("SH37")]);
  });

  it("control for M11: a refused remove keeps the row and says why", async () => {
    state.answers.removeFromPlaylist = { ok: false, error: "Spotify said no" };
    const m = menu({ removeFrom: { playlistId: "p1", position: 4 } });
    await m.click(copy("SH36"));
    expect(m.removed()).toBe(0);
    expect(state.errors).toEqual(["Spotify said no"]);
  });

  it("M1: Play from lists at most 3 playlists", () => {
    const pl = ["a", "b", "c", "d"].map((n) => ({ id: n, name: n }));
    expect(labels(menu({ playFrom: pl }).el).filter((l) => like("SH24").test(String(l)))).toEqual([
      copy("SH24", { name: "a" }),
      copy("SH24", { name: "b" }),
      copy("SH24", { name: "c" }),
    ]);
  });

  it("control for M1: three playlists are all offered", () => {
    const pl = ["a", "b", "c"].map((n) => ({ id: n, name: n }));
    expect(labels(menu({ playFrom: pl }).el).filter((l) => like("SH24").test(String(l)))).toEqual([
      copy("SH24", { name: "a" }),
      copy("SH24", { name: "b" }),
      copy("SH24", { name: "c" }),
    ]);
  });
});
