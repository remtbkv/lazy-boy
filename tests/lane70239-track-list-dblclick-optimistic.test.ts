// Lane 70239 review of a7a33e4 (finding 70208-5): the double-click play is pinned for its guard and
// the uri sent, but not for what it shows. A mutant handing playOptimistic the uri as the id
// (track-list.tsx play(), mutant D1) passes every related test; the row's playing highlight
// (`currentId === t.id`) then stays off until the next poll. Green at main, red on D1.
// Harness: lane 70231's (TrackList called as a function, hooks stubbed, useState seeded by index).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  si: 0,
  seed: {} as Record<number, unknown>,
  np: [] as unknown[][],
  stamps: [] as number[],
  atAction: -1,
}));

vi.mock("react", async (orig) => {
  const real = await orig<typeof import("react")>();
  return {
    ...real,
    useTransition: () => [false, (fn: () => Promise<void>) => void fn()],
    useEffect: () => {},
    useLayoutEffect: () => {},
    useRef: (v: unknown) => ({ current: v }),
    useState: (v: unknown) => {
      const i = state.si++;
      return [i in state.seed ? state.seed[i] : typeof v === "function" ? (v as () => unknown)() : v, () => {}];
    },
    useMemo: (fn: () => unknown) => fn(),
    useCallback: (fn: unknown) => fn,
    useSyncExternalStore: () => false,
  };
});
vi.mock("@/lib/toast", () => ({ toast: { success: () => {}, error: () => {} } }));
vi.mock("@/components/user-context", () => ({ useUid: () => "u70239" }));
vi.mock("@/components/now-playing-context", () => ({
  useNowPlaying: () => ({
    playing: null,
    playOptimistic: (...a: unknown[]) => void state.np.push(a),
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
    // Records how many Date.now stamps were taken when the action went out (lane 70419's case).
    playPlaylistTrackAction: async () => {
      state.atAction = state.stamps.length;
      return { ok: true };
    },
    trackMenuAction: ok,
  };
});

const { TrackList } = await import("@/components/track-list");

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

const T = (id: string, title: string, artist: string) => ({
  id, uri: `spotify:track:${id}`, title, artist, album: "Album", albumImage: null, durationMs: 1000,
});
const TRACKS = [T("x", "Xray", "Mid"), T("r", "Repeat", "Ace")];

beforeEach(() => {
  state.np = [];
  vi.stubGlobal("window", { getSelection: () => null, matchMedia: () => ({ matches: false }) });
});
afterEach(() => vi.unstubAllGlobals());

describe("track-list.tsx: a double-click shows that row's song as playing (review 70239, D1)", () => {
  it("playOptimistic gets the row's track id, the id the row highlight compares", async () => {
    state.si = 0;
    state.seed = { 5: TRACKS };
    const el = TrackList({ tracks: TRACKS, duplicatePositions: [], playlistId: "p1" });
    const rows = findAll(el, (e) => typeof e.props?.onDoubleClick === "function" && "onContextMenu" in e.props!);
    (rows[0].props!.onDoubleClick as () => void)();
    await new Promise((r) => setTimeout(r, 10));
    expect(state.np).toHaveLength(1);
    expect((state.np[0][0] as { id: string }).id).toBe("x");
  });

  // Lane 70396 (finding 70374-4): the duration the bar shows is pinned too, as the track-menu file
  // pins it for Play from. Red when the call passes 0 instead of `t.durationMs ?? 0` (mutant H5).
  it("playOptimistic gets the row's song length", async () => {
    state.si = 0;
    state.seed = { 5: TRACKS };
    const el = TrackList({ tracks: TRACKS, duplicatePositions: [], playlistId: "p1" });
    const rows = findAll(el, (e) => typeof e.props?.onDoubleClick === "function" && "onContextMenu" in e.props!);
    (rows[0].props!.onDoubleClick as () => void)();
    await new Promise((r) => setTimeout(r, 10));
    expect(state.np).toHaveLength(1);
    expect(state.np[0][1]).toBe(1000);
  });

  // Lane 70419 (finding 70400-5): the third argument is when the action went out, which
  // now-playing-context keeps as the np-change click time (inAppAtRef). Date.now hands out
  // strictly increasing stamps, so the stamp taken before the action differs from any taken after
  // it returns. Red when the call passes Date.now() instead of `startedAt` (mutant HM4).
  it("playOptimistic gets the stamp taken before the play action went out", async () => {
    state.si = 0;
    state.seed = { 5: TRACKS };
    state.stamps = [];
    state.atAction = -1;
    const now = vi.spyOn(Date, "now").mockImplementation(() => {
      const v = 5_000 + state.stamps.length * 7;
      state.stamps.push(v);
      return v;
    });
    try {
      const el = TrackList({ tracks: TRACKS, duplicatePositions: [], playlistId: "p1" });
      const rows = findAll(el, (e) => typeof e.props?.onDoubleClick === "function" && "onContextMenu" in e.props!);
      (rows[0].props!.onDoubleClick as () => void)();
      await new Promise((r) => setTimeout(r, 10));
    } finally {
      now.mockRestore();
    }
    expect(state.np).toHaveLength(1);
    expect(state.atAction).toBeGreaterThan(0);
    expect(state.np[0][2]).toBe(state.stamps[state.atAction - 1]);
  });
});
