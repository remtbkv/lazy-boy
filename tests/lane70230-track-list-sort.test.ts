// Lane 70230, finding 70208-4 (lane 70208's hand mutants over the track menus and track list).
// The playlist track list's sort (track-list.tsx `selectSort`, the `sorted` memo, `DEFAULT_DIR` and
// the SortMenu `direction` prop) was held by no test: picking a key from Custom flipping a hidden
// direction instead (`k === sort` as `!==`), Recently added opening oldest first, every sort
// reversed, Artist sorting by title, Recently added sorting by album, and an arrow on Custom each
// passed every related test. Each case below is red on the mutant it names (M-numbers are lane
// 70208's mutants.py ids); the control stays green on all of them.
//
// Same harness as lane7942/lane70208: TrackList is called as a function with React's hooks stubbed
// (the repo has no DOM test environment). useState answers a seeded value per call index and
// records each setter call as [index, value]. Stubbed: the server actions, the toast, the uid,
// useNowPlaying, `window`.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Track } from "@/lib/spotify";

const state = vi.hoisted(() => ({
  si: 0,
  seed: {} as Record<number, unknown>,
  sets: [] as [number, unknown][],
}));

vi.mock("react", async (orig) => {
  const real = await orig<typeof import("react")>();
  return {
    ...real,
    useTransition: () => [false, () => {}],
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
vi.mock("@/lib/toast", () => ({ toast: { success: () => {}, error: () => {} } }));
vi.mock("@/components/user-context", () => ({ useUid: () => "u70230" }));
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

const { TrackList } = await import("@/components/track-list");

type El = { type?: unknown; key?: unknown; props?: Record<string, unknown> & { children?: unknown } };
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

// TrackList's useState order: sort 0, dir 1, menu 2, selRow 3, removed 4, prevTracks 5.
const T = (id: string, title: string, artist: string, album: string, addedAt: string): Track => ({
  id,
  uri: `spotify:track:${id}`,
  title,
  artist,
  album,
  addedAt,
  albumImage: null,
  durationMs: 1000,
});
// Playlist order a,b,c. Title order a,b,c; artist c,a,b; album b,c,a; addedAt (old to new) a,c,b.
const TRACKS = [
  T("a", "Alpha", "Mid", "Zed", "2020-01-01"),
  T("b", "Bravo", "Zulu", "Able", "2024-01-01"),
  T("c", "Charlie", "Ace", "Mike", "2022-01-01"),
];
function list(seed: Record<number, unknown> = {}) {
  state.si = 0;
  state.seed = { 5: TRACKS, ...seed };
  state.sets = [];
  return TrackList({ tracks: TRACKS, duplicatePositions: [], playlistId: "p1", canRemove: true });
}
const setsOf = (i: number) => state.sets.filter(([k]) => k === i).map(([, v]) => v);
const order = (el: unknown) =>
  findAll(el, (e) => typeof e.props?.id === "string" && String(e.props.id).startsWith("t-")).map((e) =>
    String(e.props!.id).slice(2),
  );
const sortMenu = (el: unknown) =>
  findAll(el, (e) => typeof e.props?.onSelect === "function" && "options" in e.props!)[0]!.props!;
const pick = (el: unknown, k: string) => (sortMenu(el).onSelect as (k: string) => void)(k);

beforeEach(() => {
  vi.stubGlobal("window", { getSelection: () => null, matchMedia: () => ({ matches: false }) });
});
afterEach(() => {
  vi.unstubAllGlobals();
});

describe("track-list.tsx: sort key and direction (finding 70208-4)", () => {
  it("control: Custom shows playlist order, and picking Custom from a sort returns to it", () => {
    expect(order(list())).toEqual(["a", "b", "c"]);
    const el = list({ 0: "artist", 1: "desc" });
    pick(el, "original");
    expect(setsOf(0)).toEqual(["original"]);
    expect(setsOf(1)).toEqual([]);
  });

  it("M23 M24 M25: every key is selectable from Custom, with its default direction (Recently added newest first)", () => {
    const want = { title: "asc", artist: "asc", album: "asc", recent: "desc" };
    for (const [k, d] of Object.entries(want)) {
      const el = list();
      pick(el, k);
      expect([k, setsOf(0), setsOf(1)]).toEqual([k, [k], [d]]);
    }
  });

  it("M23: picking the active key flips the direction and keeps the key", () => {
    const el = list({ 0: "title", 1: "asc" });
    pick(el, "title");
    expect(setsOf(0)).toEqual([]);
    const flip = setsOf(1)[0] as (d: string) => string;
    expect(typeof flip).toBe("function");
    expect(flip("asc")).toBe("desc");
    expect(flip("desc")).toBe("asc");
  });

  it("M26: ascending sorts A to Z and descending Z to A", () => {
    expect(order(list({ 0: "title", 1: "asc" }))).toEqual(["a", "b", "c"]);
    expect(order(list({ 0: "title", 1: "desc" }))).toEqual(["c", "b", "a"]);
  });

  it("M27 M28: each key sorts by its own field", () => {
    expect(order(list({ 0: "artist", 1: "asc" }))).toEqual(["c", "a", "b"]);
    expect(order(list({ 0: "album", 1: "asc" }))).toEqual(["b", "c", "a"]);
    expect(order(list({ 0: "recent", 1: "asc" }))).toEqual(["a", "c", "b"]);
    expect(order(list({ 0: "recent", 1: "desc" }))).toEqual(["b", "c", "a"]);
  });

  it("M36: Custom order shows no direction arrow; a sort shows its direction", () => {
    expect(sortMenu(list({ 1: "desc" })).direction).toBeUndefined();
    expect(sortMenu(list({ 0: "album", 1: "desc" })).direction).toBe("desc");
  });
});
