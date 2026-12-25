// Lane 72755: the playlist page rebuilt every row on each now-playing answer (every 15 s) and on each row click,
// a 0.2 s stall at 3,000 songs. React skips a child whose element is the very one it was given last time, so the
// known answers count the row elements that are new after each change, on a 500-song list:
// - an answer that changes nothing the list shows (a new object, the song further along): 0 rows;
// - pause: the playing row alone; the next song: the old row and the new one;
// - a click: that row; a second click: the row left and the row taken; a right-click likewise;
// - a menu closing: 0 rows; a removed copy or a new sort order still redraws what it must, in order.
// TrackList is called as a function under a small hook-slot renderer (lane 70174's), so useMemo's deps are real.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { copy } from "./copy-text";

const H = vi.hoisted(() => ({
  slots: [] as { v?: unknown; set?: (u: unknown) => void; deps?: unknown[] }[],
  i: 0,
  playing: null as unknown,
  stable: { toggle: async () => ({ ok: true }), playOptimistic: () => {} },
}));
vi.mock("@/components/user-context", () => ({ useUid: () => "aaaaaaaaaaaa" }));
vi.mock("react", async (orig) => {
  const real = await orig<typeof import("react")>();
  const memo = (fn: () => unknown, deps: unknown[]) => {
    const k = H.i++;
    const s = H.slots[k];
    if (s && s.deps!.length === deps.length && s.deps!.every((d, j) => Object.is(d, deps[j]))) return s.v;
    const v = fn();
    H.slots[k] = { v, deps };
    return v;
  };
  return {
    ...real,
    useState: (init: unknown) => {
      const k = H.i++;
      if (!H.slots[k]) {
        const s: (typeof H.slots)[number] = { v: typeof init === "function" ? (init as () => unknown)() : init };
        s.set = (u) => void (s.v = typeof u === "function" ? (u as (p: unknown) => unknown)(s.v) : u);
        H.slots[k] = s;
      }
      return [H.slots[k].v, H.slots[k].set];
    },
    useMemo: memo,
    useCallback: (fn: unknown, deps: unknown[]) => memo(() => fn, deps),
    useEffect: () => {},
  };
});
vi.mock("@/lib/toast", () => ({ toast: { success: () => {}, error: () => {} } }));
vi.mock("@/components/now-playing-context", () => ({ useNowPlaying: () => ({ playing: H.playing, ...H.stable }) }));
vi.mock("@/components/track-context-menu", () => ({ TrackContextMenu: function TrackContextMenu() { return null; } }));
vi.mock("@/app/(app)/actions", () => ({ playPlaylistTrackAction: async () => ({ ok: true }) }));

const { TrackList } = await import("@/components/track-list");

const N = 500;
const TRACKS = Array.from({ length: N }, (_, i) => ({
  id: `s${i}`, uri: `spotify:track:s${i}`, title: `Song ${String(N - i).padStart(3, "0")}`, artist: "Artist", album: "Album", albumImage: null, durationMs: 1000,
}));
const DUPES: number[] = [];
type El = { type?: unknown; props?: Record<string, unknown> };
function find(node: unknown, pred: (e: El) => boolean, out: El[] = []): El[] {
  if (Array.isArray(node)) for (const n of node) find(n, pred, out);
  else if (node && typeof node === "object") {
    const el = node as El;
    if (el.props && pred(el)) out.push(el);
    find(el.props?.children, pred, out);
  }
  return out;
}
const render = () => {
  H.i = 0;
  const tree = TrackList({ tracks: TRACKS, duplicatePositions: DUPES, playlistId: "p1", canRemove: true });
  const items = (find(tree, (e) => e.type === "ul")[0].props!.children as El[]).flat() as El[];
  return { tree, items, ids: items.map((e) => String(e.props!.id).slice(2)) };
};
/** The rows of `b` whose element is not the one `a` had at that place. */
const redrawn = (a: El[], b: El[]) => b.flatMap((e, i) => (e === a[i] ? [] : [i]));
const box = (item: El) => find(item, (e) => typeof e.props?.onContextMenu === "function")[0];
const play = (i: number, progressMs = 0, isPlaying = true) => {
  H.playing = { track: { id: `s${i}`, title: "", artist: "", albumImage: null }, isPlaying, progressMs, durationMs: 1000, context: null };
};
const click = (item: El) => (box(item).props!.onClick as () => void)();
const rightClick = (item: El) =>
  (box(item).props!.onContextMenu as (e: unknown) => void)({ preventDefault() {}, stopPropagation() {}, clientX: 5, clientY: 6 });

beforeEach(() => {
  H.slots = [];
  H.playing = null;
  vi.stubGlobal("window", { getSelection: () => null, matchMedia: () => ({ matches: true }) });
});

describe("72755: only the rows whose state changed are redrawn", () => {
  it("now-playing answers: none for the same song, one for a pause, two for the next song", () => {
    play(10);
    const a = render();
    expect(a.items).toHaveLength(N);
    play(10, 15_000);
    const b = render();
    // The playing row may be made again; no other row is.
    expect(redrawn(a.items, b.items).filter((i) => i !== 10)).toEqual([]);
    play(10, 15_000, false);
    const c = render();
    expect(redrawn(b.items, c.items)).toEqual([10]);
    expect(find(c.items[10], (e) => e.props?.["aria-label"] === copy("PD14"))).toHaveLength(1);
    play(11);
    const d = render();
    expect(redrawn(c.items, d.items)).toEqual([10, 11]);
    expect(find(d.items, (e) => e.type === "button")).toHaveLength(1);
    expect(String(box(d.items[11]).props!.className)).toContain("bg-white/5");
  });

  it("clicks and right-clicks: the row left and the row taken", () => {
    const a = render();
    click(a.items[3]);
    const b = render();
    expect(redrawn(a.items, b.items)).toEqual([3]);
    expect(String(box(b.items[3]).props!.className)).toContain("den-rowsel");
    rightClick(b.items[7]);
    const c = render();
    expect(redrawn(b.items, c.items)).toEqual([3, 7]);
    const menu = find(c.tree, (e) => (e.type as { name?: string })?.name === "TrackContextMenu")[0];
    expect(menu.props).toMatchObject({ x: 5, y: 6, track: TRACKS[7], removeFrom: { playlistId: "p1", position: 7, copies: 1 } });
    (menu.props!.onClose as () => void)();
    const d = render();
    expect(redrawn(c.items, d.items).filter((i) => i !== 7)).toEqual([]);
  });

  it("a new sort order and a removed row still show", () => {
    render();
    const sortMenu = find(render().tree, (e) => typeof e.props?.onSelect === "function")[0];
    (sortMenu.props!.onSelect as (k: string) => void)("title");
    const b = render();
    expect(b.ids[0]).toBe(`s${N - 1}`);
    rightClick(b.items[0]);
    const menu = find(render().tree, (e) => (e.type as { name?: string })?.name === "TrackContextMenu")[0];
    expect(menu.props!.track).toBe(TRACKS[N - 1]);
    (menu.props!.onRemoved as () => void)();
    const c = render();
    expect(c.items).toHaveLength(N - 1);
    expect(c.ids[0]).toBe(`s${N - 2}`);
  });
});
