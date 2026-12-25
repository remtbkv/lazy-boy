// Lane 70228, finding 70208-1 (lane 70208's hand-mutant pass over the track menus). No test held
// which track and which context the track right-click menu hands to its server actions
// (track-context-menu.tsx): Play now `playTrackAction(track.uri)`, Play from
// `playFromPlaylistAction(p.id, track.uri)`, Add to queue `addToQueueAction(track.uri)`, Save to
// Liked `saveToLikedAction(track.id)`, Remove `removeFromPlaylistAction(removeFrom.playlistId,
// track.uri, removeFrom.position)`. Lane 70208's mutants M13 (Play by id), M14 (Play from with its
// arguments swapped), M15 (Add to queue by id), M16 (Save to Liked by uri) and M17 (Remove at
// position + 1) each passed every related test. Spotify refuses a play or a queue add by id, a
// swapped Play from starts `spotify:playlist:spotify:track:…`, and Remove at the wrong position
// takes out another copy of a repeated song or refuses with "This playlist changed on Spotify"
// (actions.ts `if (order[position] !== uri)`). Each case below is red on its mutant; the control
// is green on all five.
//
// Same harness as lane7942: the component is called as a function with React's hooks stubbed (the
// repo has no DOM test environment), useTransition's start runs the action and keeps its promise.
// Real: track-context-menu.tsx, np-change.ts, home-recovery.ts. Stubbed: the server actions (each
// call recorded), the toast, useNowPlaying, `window`.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { copy } from "./copy-text";

const state = vi.hoisted(() => ({
  transitions: [] as Promise<unknown>[],
  errors: [] as unknown[],
  successes: [] as unknown[],
  calls: [] as [string, ...unknown[]][],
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
    useMemo: (fn: () => unknown) => fn(),
    useCallback: (fn: unknown) => fn,
  };
});
vi.mock("@/lib/toast", () => ({
  toast: {
    success: (m: unknown) => state.successes.push(m),
    error: (m: unknown) => state.errors.push(m),
    loading: () => {}, // lane 71792 (71787-12): the pending toast
  },
}));
vi.mock("@/components/user-context", () => ({ useUid: () => "u70228" }));
vi.mock("@/components/now-playing-context", () => ({
  useNowPlaying: () => ({ playing: null, playOptimistic: () => {}, refresh: () => {} }),
}));
vi.mock("@/app/(app)/actions", () => {
  const rec =
    (name: string) =>
    async (...args: unknown[]) => {
      state.calls.push([name, ...args]);
      return { ok: true };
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
function byLabel(node: unknown, label: string): El | null {
  if (!node || typeof node !== "object") return null;
  if (Array.isArray(node)) {
    for (const n of node) {
      const hit = byLabel(n, label);
      if (hit) return hit;
    }
    return null;
  }
  const el = node as El;
  if (el.props?.label === label) return el;
  return byLabel(el.props?.children, label);
}
const flush = () => Promise.all(state.transitions).then(() => new Promise((r) => setTimeout(r, 10)));

// id and uri differ, so an item that sends the wrong one is told apart.
const track = {
  id: "t1",
  uri: "spotify:track:t1",
  title: "Song",
  artist: "Artist",
  album: "Album",
  albumImage: null,
  durationMs: 200_000,
};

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
  return { click, closed: () => closed, removed: () => removed };
}

beforeEach(() => {
  state.transitions = [];
  state.errors = [];
  state.successes = [];
  state.calls = [];
  vi.stubGlobal("window", { getSelection: () => null, matchMedia: () => ({ matches: false }) });
});
afterEach(() => {
  vi.unstubAllGlobals();
});

describe("track-context-menu.tsx: which track and context each item sends to its action (finding 70208-1)", () => {
  it("M13: Play now plays the track's uri", async () => {
    await menu({ withPlay: true }).click(copy("SH21"));
    expect(state.calls).toEqual([["playTrack", "u70228", "spotify:track:t1"]]);
  });

  it("M14: Play from <playlist> sends (playlist id, track uri) in that order", async () => {
    await menu({ playFrom: [{ id: "p1", name: "Mix" }] }).click(copy("SH24", { name: "Mix" }));
    expect(state.calls).toEqual([["playFromPlaylist", "u70228", "p1", "spotify:track:t1"]]);
  });

  it("M15: Add to queue sends the track's uri", async () => {
    await menu().click(copy("SH27"));
    expect(state.calls).toEqual([["addToQueue", "u70228", "spotify:track:t1"]]);
  });

  it("M16: Save to Liked Songs sends the track's id", async () => {
    await menu().click(copy("SH33"));
    expect(state.calls).toEqual([["saveToLiked", "u70228", "t1"]]);
  });

  it("M17: Remove from playlist removes the copy at the row's own playlist position", async () => {
    // A song repeated at positions 4 and 5: the row at 4 must name 4, not its neighbor.
    const m = menu({ removeFrom: { playlistId: "p1", position: 4 } });
    await m.click(copy("SH36"));
    expect(state.calls).toEqual([["removeFromPlaylist", "u70228", "p1", "spotify:track:t1", 4, undefined]]); // copies: lane 71790, 71785-3
    expect(m.removed()).toBe(1);
  });

  it("control: each item calls its own action once, closes the menu and toasts success", async () => {
    const m = menu({ withPlay: true, playFrom: [{ id: "p1", name: "Mix" }], removeFrom: { playlistId: "p1", position: 4 } });
    for (const label of [copy("SH21"), copy("SH24", { name: "Mix" }), copy("SH27"), copy("SH33"), copy("SH36")]) {
      await m.click(label);
    }
    expect(state.calls.map((c) => c[0])).toEqual([
      "playTrack",
      "playFromPlaylist",
      "addToQueue",
      "saveToLiked",
      "removeFromPlaylist",
    ]);
    expect(m.closed()).toBe(5);
    expect(state.successes).toEqual([
      copy("SH22", { title: "Song" }),
      copy("SH25", { name: "Mix" }),
      copy("SH28"),
      copy("SH34"), // Spotify's wording (71779 C2, lane 71794)
      copy("SH37"),
    ]);
    expect(state.errors).toEqual([]);
  });
});
