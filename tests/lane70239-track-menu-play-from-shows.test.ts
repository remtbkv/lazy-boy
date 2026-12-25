// Lane 70239 review of 50a8607 (finding 70208-2): the optimistic show is pinned for Play now only.
// "Play from <playlist>" runs the same playAndShow, but a mutant that drops it at the Play from
// call site (`run(() => playFromPlaylistAction(p.id, track.uri), ...)`, mutant A2) passes every
// related test, and the bar then waits for the next poll after a Play from. Green at main, red on A2.
// Harness: lane 70229's (component called as a function, hooks stubbed, actions recorded).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { copy } from "./copy-text";

const state = vi.hoisted(() => ({
  transitions: [] as Promise<unknown>[],
  calls: [] as [string, ...unknown[]][],
  np: [] as unknown[][],
}));

vi.mock("react", async (orig) => {
  const real = await orig<typeof import("react")>();
  return {
    ...real,
    useTransition: () => [false, (fn: () => Promise<void>) => void state.transitions.push(Promise.resolve().then(fn))],
    useEffect: () => {},
    useLayoutEffect: () => {},
    useRef: (v: unknown) => ({ current: v }),
    useState: (v: unknown) => [typeof v === "function" ? (v as () => unknown)() : v, () => {}],
  };
});
vi.mock("@/lib/toast", () => ({ toast: { success: () => {}, error: () => {}, loading: () => {} } }));
vi.mock("@/components/user-context", () => ({ useUid: () => "u70239" }));
vi.mock("@/components/now-playing-context", () => ({
  useNowPlaying: () => ({
    playing: null,
    playOptimistic: (...a: unknown[]) => void state.np.push(["playOptimistic", ...a]),
    refresh: () => void state.np.push(["refresh"]),
  }),
}));
vi.mock("@/app/(app)/actions", () => {
  const rec = (name: string) => async (...args: unknown[]) => {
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

const track = { id: "t1", uri: "spotify:track:t1", title: "Song", artist: "Artist", album: "Album", albumImage: null, durationMs: 200_000 };

beforeEach(() => {
  state.transitions = [];
  state.calls = [];
  state.np = [];
  vi.stubGlobal("window", { getSelection: () => null, matchMedia: () => ({ matches: false }) });
});
afterEach(() => vi.unstubAllGlobals());

describe("track-context-menu.tsx: Play from shows the song on the bar (review 70239, A2)", () => {
  it("a successful Play from hands playOptimistic the track and its duration, then refreshes", async () => {
    const el = TrackContextMenu({ track, x: 1, y: 1, onClose: () => {}, playFrom: [{ id: "p1", name: "Mix" }] });
    (byLabel(el, copy("SH24", { name: "Mix" }))!.props!.onClick as () => void)();
    await Promise.all(state.transitions);
    await new Promise((r) => setTimeout(r, 10));
    expect(state.calls).toEqual([["playFromPlaylist", "u70239", "p1", "spotify:track:t1"]]);
    expect(state.np.map((c) => c[0])).toEqual(["playOptimistic", "refresh"]);
    expect((state.np[0][1] as { id: string }).id).toBe("t1");
    expect(state.np[0][2]).toBe(200_000);
  });
});
