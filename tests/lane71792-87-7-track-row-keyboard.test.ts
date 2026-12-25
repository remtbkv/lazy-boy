// Lane 71792, finding 71787-7, the keyboard half (pending Rem): a playlist page's rows played on
// double-click and opened their menu on right-click only, on a div with no tabIndex, so with a
// keyboard no row could be reached. Now a row takes focus (tabIndex 0), Enter plays it as a
// double-click does, and the browser's keyboard contextmenu (the menu key, Shift+F10), which may
// carry no pointer position, opens the menu at the row. The touch half (a per-row button) is Rem's.
//
// No DOM: TrackList is called as a function with React's hooks stubbed by slots (the approach of
// main's tests/lane70405-harness.ts). Stubbed: the play action, playThenShow, the provider.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const H = vi.hoisted(() => ({ slots: [] as { v: unknown }[], i: 0 }));
vi.mock("@/components/user-context", () => ({ useUid: () => "aaaaaaaaaaaa" }));
vi.mock("react", async (orig) => {
  const real = await orig<typeof import("react")>();
  return {
    ...real,
    useState: (init: unknown) => {
      const k = H.i++;
      H.slots[k] ??= { v: typeof init === "function" ? (init as () => unknown)() : init };
      const s = H.slots[k];
      return [s.v, (u: unknown) => void (s.v = typeof u === "function" ? (u as (p: unknown) => unknown)(s.v) : u)];
    },
    useMemo: (fn: () => unknown) => fn(),
    useEffect: () => {},
  };
});
const played = vi.hoisted(() => [] as string[]);
vi.mock("@/app/(app)/actions", () => ({ playPlaylistTrackAction: async (_u: string, _p: string, uri: string) => (played.push(uri), { ok: true }) }));
vi.mock("@/lib/np-change", () => ({ playThenShow: async (action: () => Promise<{ ok: boolean }>) => action() }));
vi.mock("@/components/now-playing-context", () => ({ useNowPlaying: () => ({ playing: null, toggle: async () => ({ ok: true }), playOptimistic: () => {} }) }));
vi.mock("@/lib/toast", () => ({ toast: { error: () => {}, success: () => {} } }));

const { TrackList } = await import("@/components/track-list");
const { TrackContextMenu } = await import("@/components/track-context-menu");

type El = { type: unknown; props: Record<string, unknown> };
const walk = (n: unknown, out: El[] = []): El[] => {
  if (Array.isArray(n)) n.forEach((c) => walk(c, out));
  else if (n && typeof n === "object" && "props" in n) {
    out.push(n as El);
    walk((n as El).props.children, out);
  }
  return out;
};
const tracks = ["a", "b"].map((k) => ({ id: `t-${k}`, uri: `spotify:track:${k}`, title: `Song ${k}`, artist: "A", album: "X", albumImage: null, durationMs: 1000 }));
const props = { tracks, duplicatePositions: [], playlistId: "p1", canRemove: true };
const render = () => {
  H.i = 0;
  return walk((TrackList as (p: unknown) => unknown)(props));
};
const rows = () => render().filter((e) => e.type === "div" && typeof e.props.onDoubleClick === "function");

beforeEach(() => {
  H.slots = [];
  played.length = 0;
  vi.stubGlobal("window", { matchMedia: () => ({ matches: true }), getSelection: () => null });
});
afterEach(() => vi.unstubAllGlobals());

describe("71787-7: a playlist row has a keyboard path", () => {
  it("every row takes focus", () => {
    expect(rows().map((r) => r.props.tabIndex)).toEqual([0, 0]);
  });

  it("Enter on a focused row plays it, as a double-click does", async () => {
    const row = rows()[1];
    const self = {};
    const e = { key: "Enter", target: self, currentTarget: self, prevented: false, preventDefault() { this.prevented = true; } };
    (row.props.onKeyDown as (e: unknown) => void)(e);
    await Promise.resolve();
    expect([played, e.prevented]).toEqual([["spotify:track:b"], true]);
  });

  it("Enter on a button inside the row (the play/pause control) is left to that button", async () => {
    const row = rows()[0];
    (row.props.onKeyDown as (e: unknown) => void)({ key: "Enter", target: {}, currentTarget: {}, preventDefault() {} });
    await Promise.resolve();
    expect(played).toEqual([]);
  });

  it("a keyboard contextmenu with no pointer position opens the menu at the row", () => {
    const row = rows()[0];
    (row.props.onContextMenu as (e: unknown) => void)({
      clientX: 0,
      clientY: 0,
      preventDefault() {},
      stopPropagation() {},
      currentTarget: { getBoundingClientRect: () => ({ left: 100, bottom: 240 }) },
    });
    const menu = render().find((e) => e.type === TrackContextMenu)!;
    expect([menu.props.x, menu.props.y]).toEqual([116, 240]);
  });

  it("a right-click still opens the menu at the pointer", () => {
    const row = rows()[0];
    (row.props.onContextMenu as (e: unknown) => void)({
      clientX: 300,
      clientY: 50,
      preventDefault() {},
      stopPropagation() {},
      currentTarget: { getBoundingClientRect: () => ({ left: 100, bottom: 240 }) },
    });
    const menu = render().find((e) => e.type === TrackContextMenu)!;
    expect([menu.props.x, menu.props.y]).toEqual([300, 50]);
  });
});
