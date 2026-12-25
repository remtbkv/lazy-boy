// Lane 70231, finding 70208-5: which row of the playlist track list a right-click, a Remove and a
// double-click act on was held by no test. On a sorted list a row's display index is not its
// playlist position, and a repeated song has two rows with the same id and uri, so a Remove that
// carried the display index would name another row: the action refuses ("This playlist changed on
// Spotify") or takes out the other copy, and the list hides the wrong row until it revalidates.
// Each case passes at main and fails on the hand mutant it names (lane 70208's mutants.py ids):
// M34 track-list.tsx `pos: i` in the right-click, M31 Remove offered without canRemove, M32 the
// next row hidden, M29 the hide inverted, M35 the hide kept over a new server list, M20 a play
// without a playlist, M21 a play by id. The control stays green on every one of them.
//
// Same harness as lane7942/lane70208: TrackList is called as a function with React's hooks stubbed
// (the repo has no DOM test environment). useState answers a seeded value per call index and records
// each setter call as [index, value]. Real: track-list.tsx, track-context-menu.tsx, np-change.ts,
// home-recovery.ts. Stubbed: the server actions (each call recorded), the toast, useNowPlaying, `window`.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  si: 0,
  seed: {} as Record<number, unknown>,
  sets: [] as [number, unknown][],
  errors: [] as unknown[],
  calls: [] as [string, ...unknown[]][],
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
      const val = i in state.seed ? state.seed[i] : typeof v === "function" ? (v as () => unknown)() : v;
      return [val, (n: unknown) => void state.sets.push([i, n])];
    },
    useMemo: (fn: () => unknown) => fn(),
    useCallback: (fn: unknown) => fn,
    useSyncExternalStore: () => false,
  };
});
vi.mock("@/lib/toast", () => ({
  toast: { success: () => {}, error: (m: unknown) => state.errors.push(m) },
}));
vi.mock("@/components/user-context", () => ({ useUid: () => "u70231" }));
vi.mock("@/components/now-playing-context", () => ({
  useNowPlaying: () => ({ playing: null, playOptimistic: () => {}, refresh: () => {}, toggle: async () => ({ ok: true }) }),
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
    playPlaylistTrackAction: rec("playPlaylistTrack"),
    trackMenuAction: rec("trackMenu"),
  };
});

const { TrackContextMenu } = await import("@/components/track-context-menu");
const { TrackList } = await import("@/components/track-list");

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

const T = (id: string, title: string, artist: string) => ({
  id,
  uri: `spotify:track:${id}`,
  title,
  artist,
  album: "Album",
  albumImage: null,
  durationMs: 1000,
});
// Stored positions 0..3; the song "r" is at 1 and 3. Sorted by artist (asc) the list shows
// r (stored 1), r (stored 3), x (stored 0), y (stored 2): display index and position differ on every row.
const TRACKS = [T("x", "Xray", "Mid"), T("r", "Repeat", "Ace"), T("y", "Yankee", "Zulu"), T("r", "Repeat", "Ace")];
const BY_ARTIST = { 0: "artist", 1: "asc" };

// TrackList's useState order: sort 0, dir 1, menu 2, selRow 3, removed 4, prevTracks 5.
function list(seed: Record<number, unknown> = {}, props: Record<string, unknown> = {}) {
  state.si = 0;
  state.seed = { 5: TRACKS, ...seed };
  state.sets = [];
  return TrackList({ tracks: TRACKS, duplicatePositions: [3], playlistId: "p1", canRemove: true, ...props });
}
const setsOf = (i: number) => state.sets.filter(([k]) => k === i).map(([, v]) => v);
const rows = (el: unknown) =>
  findAll(el, (e) => typeof e.props?.onDoubleClick === "function" && "onContextMenu" in e.props!);
const ids = (el: unknown) =>
  findAll(el, (e) => typeof e.props?.id === "string" && String(e.props.id).startsWith("t-")).map((e) =>
    String(e.props!.id).slice(2),
  );
type Menu = { x: number; y: number; track: { id: string; uri: string }; pos: number };
function rightClick(row: El): Menu {
  (row.props!.onContextMenu as (e: unknown) => void)({
    preventDefault: () => {},
    stopPropagation: () => {},
    clientX: 5,
    clientY: 6,
  });
  const m = setsOf(2);
  return m[m.length - 1] as Menu;
}
// The stored position each shown row's right-click carries, in display order.
const positions = (el: unknown) => rows(el).map((r) => rightClick(r).pos);
const menuOf = (el: unknown) => findAll(el, (e) => e.type === TrackContextMenu)[0] ?? null;
const flush = () => new Promise((r) => setTimeout(r, 10));

beforeEach(() => {
  state.errors = [];
  state.calls = [];
  vi.stubGlobal("window", { getSelection: () => null, matchMedia: () => ({ matches: false }) });
});
afterEach(() => {
  vi.unstubAllGlobals();
});

describe("track-list.tsx: which row a right-click, a Remove and a double-click act on", () => {
  it("control: Custom shows stored order and Artist sorts the repeated song's two copies first", () => {
    expect(ids(list())).toEqual(["x", "r", "y", "r"]);
    expect(ids(list(BY_ARTIST))).toEqual(["r", "r", "x", "y"]);
    expect(rows(list(BY_ARTIST))).toHaveLength(4);
  });

  it("M34: a right-click on a sorted list carries the row's stored position, not its display index", () => {
    expect(positions(list(BY_ARTIST))).toEqual([1, 3, 0, 2]);
    const second = rightClick(rows(list(BY_ARTIST))[1]);
    expect(second).toEqual({ x: 5, y: 6, track: TRACKS[3], pos: 3 });
  });

  it("M34 M31 M32: Remove on the second copy names stored position 3 and hides that copy only", () => {
    const opened = rightClick(rows(list(BY_ARTIST))[1]);
    const m = menuOf(list({ ...BY_ARTIST, 2: opened }))!;
    expect(m.props!.track).toBe(TRACKS[3]);
    expect(m.props!.removeFrom).toEqual({ playlistId: "p1", position: 3, copies: 2 }); // copies: lane 71790, 71785-3
    (m.props!.onRemoved as () => void)();
    const add = setsOf(4)[0] as (s: Set<number>) => Set<number>;
    const hidden = add(new Set());
    expect([...hidden]).toEqual([3]);
    // The list with that copy hidden still shows the first copy (stored 1) and the other two songs.
    expect(positions(list({ ...BY_ARTIST, 4: hidden }))).toEqual([1, 0, 2]);
  });

  it("M31: Remove is offered only when the user can remove from the playlist", () => {
    const open = { x: 1, y: 1, track: TRACKS[3], pos: 3 };
    expect(menuOf(list({ 2: open }))!.props!.removeFrom).toEqual({ playlistId: "p1", position: 3, copies: 2 }); // copies: lane 71790, 71785-3
    expect(menuOf(list({ 2: open }, { canRemove: false }))!.props!.removeFrom).toBeUndefined();
    expect(menuOf(list({ 2: open }, { canRemove: undefined }))!.props!.removeFrom).toBeUndefined();
    expect(menuOf(list({ 2: open }, { playlistId: undefined }))!.props!.removeFrom).toBeUndefined();
  });

  it("M32: onRemoved adds the open menu's own position to the hidden set, keeping earlier ones", () => {
    const m = menuOf(list({ 2: { x: 1, y: 1, track: TRACKS[1], pos: 1 } }))!;
    (m.props!.onRemoved as () => void)();
    const add = setsOf(4)[0] as (s: Set<number>) => Set<number>;
    expect([...add(new Set([0]))].sort()).toEqual([0, 1]);
  });

  it("M29: a hidden row drops out and every other row stays", () => {
    expect(positions(list({ ...BY_ARTIST, 4: new Set([1]) }))).toEqual([3, 0, 2]);
    expect(ids(list({ 4: new Set([3]) }))).toEqual(["x", "r", "y"]);
  });

  it("M35: a new server list clears the hidden rows; the same list keeps them", () => {
    list({ 4: new Set([3]), 5: [...TRACKS] });
    expect(setsOf(5)).toEqual([TRACKS]);
    expect(setsOf(4).map((s) => [...(s as Set<number>)])).toEqual([[]]);
    list({ 4: new Set([3]) });
    expect(setsOf(4)).toEqual([]);
  });

  it("M20: with no playlist a double-click plays nothing", async () => {
    (rows(list(BY_ARTIST, { playlistId: undefined }))[1].props!.onDoubleClick as () => void)();
    await flush();
    expect(state.calls).toEqual([]);
  });

  it("M21: a double-click on a sorted row plays that row's uri in the playlist", async () => {
    (rows(list(BY_ARTIST))[2].props!.onDoubleClick as () => void)();
    await flush();
    expect(state.calls).toEqual([["playPlaylistTrack", "u70231", "p1", "spotify:track:x"]]);
    expect(state.errors).toEqual([]);
  });
});
