// Lane 71792, finding 71787-10, the track menu (pending Rem): the custom right-click menu had no
// role="menu" or menuitem, focus was not moved into it, and the arrow keys did nothing (Escape
// worked). Now the container is role="menu" with the track's title as its name, each item is a
// menuitem, the first item takes focus when the menu opens, and ArrowDown, ArrowUp, Home and End
// move focus among the enabled items, wrapping, without the key reaching the page.
//
// No DOM: TrackContextMenu is called as a function with React's hooks stubbed (the approach of
// main's tests/lane70405-harness.ts); its ref gets a fake element whose items are focus spies.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { copy } from "./copy-text";

const H = vi.hoisted(() => ({ effects: [] as (() => void | (() => void))[], layout: [] as (() => void)[] }));
vi.mock("@/components/user-context", () => ({ useUid: () => "aaaaaaaaaaaa" }));
vi.mock("react", async (orig) => {
  const real = await orig<typeof import("react")>();
  return {
    ...real,
    useState: (init: unknown) => [typeof init === "function" ? (init as () => unknown)() : init, () => {}],
    useRef: (init: unknown) => ({ current: init }),
    useEffect: (fn: () => void | (() => void)) => void H.effects.push(fn),
    useLayoutEffect: (fn: () => void) => void H.layout.push(fn),
    useTransition: () => [false, () => {}],
  };
});
vi.mock("@/lib/toast", () => ({ toast: { success: () => {}, error: () => {}, loading: () => {} } }));
vi.mock("@/app/(app)/actions", () => ({}));
vi.mock("@/components/now-playing-context", () => ({ useNowPlaying: () => ({ playOptimistic: () => {}, refresh: () => {} }) }));
vi.mock("@/lib/np-change", () => ({ playThenShow: async () => ({ ok: true }) }));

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
const track = { id: "t1", uri: "spotify:track:t1", title: "Song", artist: "A", albumImage: null, durationMs: 1000 };

let focused: string[];
const item = (name: string) => ({ name, focus: () => void focused.push(name) });
const items = [item("play"), item("queue"), item("like")];

function open() {
  const menu = (TrackContextMenu as (p: unknown) => El)({ track, x: 0, y: 0, onClose: () => {}, withPlay: true });
  const ref = menu.props.ref as { current: unknown };
  ref.current = {
    querySelector: () => items[0],
    querySelectorAll: () => items,
    getBoundingClientRect: () => ({ width: 100, height: 100 }),
  };
  for (const fn of H.effects.splice(0)) fn();
  return menu;
}
const key = (menu: El, k: string) => {
  const e = { key: k, defaultPrevented: false, stopped: false, preventDefault() { this.defaultPrevented = true; }, stopPropagation() { this.stopped = true; } };
  (menu.props.onKeyDown as (e: unknown) => void)(e);
  return e;
};

beforeEach(() => {
  H.effects = [];
  H.layout = [];
  focused = [];
  vi.stubGlobal("window", { innerWidth: 1200, innerHeight: 800, addEventListener: () => {}, removeEventListener: () => {} });
  vi.stubGlobal("requestAnimationFrame", () => 0);
  vi.stubGlobal("cancelAnimationFrame", () => {});
  vi.stubGlobal("document", { activeElement: null });
});
afterEach(() => vi.unstubAllGlobals());

describe("71787-10: the track menu is a menu", () => {
  it("role menu named for the track; each item a menuitem", () => {
    const menu = open();
    expect([menu.props.role, menu.props["aria-label"]]).toEqual(["menu", "Song"]);
    const Item = walk(menu).find((e) => e.props.label === copy("SH27"))!;
    const button = (Item.type as (p: unknown) => El)(Item.props);
    expect(button.props.role).toBe("menuitem");
  });

  it("the first item takes focus when the menu opens", () => {
    open();
    expect(focused).toEqual(["play"]);
  });

  it("ArrowDown and ArrowUp move focus, wrapping; Home and End jump; the key stops at the menu", () => {
    const menu = open();
    focused = [];
    (document as { activeElement: unknown }).activeElement = items[0];
    const e = key(menu, "ArrowDown");
    expect([e.defaultPrevented, e.stopped]).toEqual([true, true]);
    (document as { activeElement: unknown }).activeElement = items[2];
    key(menu, "ArrowDown");
    (document as { activeElement: unknown }).activeElement = items[0];
    key(menu, "ArrowUp");
    key(menu, "Home");
    key(menu, "End");
    expect(focused).toEqual(["queue", "play", "like", "play", "like"]);
  });

  it("other keys are left alone", () => {
    const menu = open();
    focused = [];
    const e = key(menu, "a");
    expect([e.defaultPrevented, e.stopped, focused]).toEqual([false, false, []]);
  });
});
