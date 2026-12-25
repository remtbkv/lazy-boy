// Lane 72776: review 72775 of the touch hold (1 the keyboard dropping closed the menu, 2 the late
// friend rows ran it off the screen, 3 a tap on another search row left it open, 6 a drift before the
// lift closed it) and the phone study's F2, F3, F5 and F7. F1 and F8 sit in lane72767's file, on its
// Home harness; F9 in lane71503's.
//
// The repo has no DOM test environment: components are called as functions with React's hooks in
// slots, `window` is a plain EventTarget. Real: track-context-menu.tsx, track-list.tsx,
// request-row.tsx. The same behavior in a browser: the lane's own checks (its REPORT.md).
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { copy } from "./copy-text";

const H = vi.hoisted(() => ({
  slots: [] as { v?: unknown; set?: (u: unknown) => void; ref?: { current: unknown } }[],
  i: 0,
  layout: [] as (() => void | (() => void))[],
  runLayout: false,
  calls: [] as unknown[][],
  hover: false,
}));
vi.mock("react", async (orig) => {
  const real = await orig<typeof import("react")>();
  return {
    ...real,
    useTransition: () => [false, (fn: () => unknown) => void fn()],
    useEffect: () => {},
    useLayoutEffect: (fn: () => void | (() => void)) => void H.layout.push(fn),
    useMemo: (fn: () => unknown) => fn(),
    useRef: (v: unknown) => (H.slots[H.i++] ??= { ref: { current: v } }).ref,
    useState: (init: unknown) => {
      const s = (H.slots[H.i++] ??= { v: typeof init === "function" ? (init as () => unknown)() : init });
      s.set ??= (u) => void (s.v = typeof u === "function" ? (u as (p: unknown) => unknown)(s.v) : u);
      return [s.v, s.set];
    },
  };
});
const ok = vi.hoisted(() => (name: string) => async (...a: unknown[]) => {
  H.calls.push([name, ...a]);
  return { ok: true, path: "/api/join/link?t=abc" };
});
vi.mock("@/lib/toast", () => ({ toast: { success: () => {}, error: () => {}, loading: () => {} } }));
vi.mock("@/components/now-playing-context", () => ({
  useNowPlaying: () => ({ playing: null, playOptimistic: () => {}, refresh: () => {}, toggle: ok("toggle") }),
}));
vi.mock("@/app/(app)/friends/actions", () => ({ linkedFriendsAction: ok("friends"), queueForFriendAction: ok("queueFor") }));
vi.mock("@/app/(app)/actions", () =>
  Object.fromEntries(
    ["addToQueueAction", "playFromPlaylistAction", "playTrackAction", "removeFromPlaylistAction", "saveToLikedAction", "playPlaylistTrackAction", "trackMenuAction"].map((n) => [n, ok(n)]),
  ),
);
vi.mock("@/app/(app)/admin/requests/actions", () => ({ decideRequestAction: ok("decide"), joinLinkAction: ok("joinLink") }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: () => {} }) }));
vi.mock("@/components/user-context", () => ({ useUid: () => "aaaaaaaaaaaa" }));

const { TrackContextMenu, armMenuClosers } = await import("@/components/track-context-menu");
const { TrackList } = await import("@/components/track-list");
const { RequestRow } = await import("@/app/(app)/admin/requests/request-row");

type El = { type: unknown; props: Record<string, unknown> };
function elements(node: unknown, out: El[] = []): El[] {
  if (Array.isArray(node)) for (const n of node) elements(n, out);
  else if (node && typeof node === "object" && "props" in node) {
    out.push(node as El);
    elements((node as El).props.children, out);
  }
  return out;
}
const text = (n: unknown): string =>
  Array.isArray(n) ? n.map(text).join("") : n && typeof n === "object" && "props" in n ? text((n as El).props.children) : typeof n === "string" ? n : "";
/** One render from the kept slots. */
const draw = (fn: unknown, props: unknown) => {
  H.i = 0;
  H.layout = [];
  return elements((fn as (p: unknown) => unknown)(props));
};

const T = { id: "a", uri: "spotify:track:a", title: "Alpha", artist: "Artist", album: "Album", albumImage: null, durationMs: 1000 };
const src = (p: string) => readFileSync(new URL(`../src/${p}`, import.meta.url), "utf8");

let win: EventTarget & { innerWidth: number; innerHeight: number };
beforeEach(() => {
  vi.useFakeTimers();
  Object.assign(H, { slots: [], i: 0, layout: [], calls: [], hover: false });
  win = Object.assign(new EventTarget(), {
    innerWidth: 390,
    innerHeight: 664,
    matchMedia: () => ({ matches: H.hover }),
    location: { origin: "https://app.test" },
  });
  vi.stubGlobal("window", win);
  vi.stubGlobal("requestAnimationFrame", (cb: () => void) => setTimeout(cb, 16));
  vi.stubGlobal("cancelAnimationFrame", (h: ReturnType<typeof setTimeout>) => clearTimeout(h));
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("the menu's closers (review 72775, 1, 3 and 6)", () => {
  const inside = { closest: (s: string) => (s === "[data-den-menu]" ? {} : null) };
  let closed: number;
  function arm(shown?: boolean) {
    closed = 0;
    const off = armMenuClosers(() => void closed++, shown);
    vi.advanceTimersByTime(16);
    return off;
  }
  /** Sends `type`; whether it was prevented and stopped. */
  function send(type: string, target: unknown = { closest: () => null }) {
    const ev = new Event(type, { cancelable: true });
    Object.defineProperty(ev, "target", { value: target });
    const stop = vi.spyOn(ev, "stopPropagation");
    win.dispatchEvent(ev);
    return ev.defaultPrevented && stop.mock.calls.length > 0;
  }

  it("on a phone the keyboard dropping (a height change) leaves it open; turning the phone closes it", () => {
    arm();
    win.innerHeight = 844;
    send("resize");
    expect(closed).toBe(0);
    win.innerWidth = 844;
    send("resize");
    expect(closed).toBe(1);
  });

  it("on a phone a scroll closes it only after a new press", () => {
    arm();
    send("scroll");
    expect(closed).toBe(0);
    send("pointerdown");
    send("scroll");
    expect(closed).toBe(1);
  });

  it("on a phone a tap outside closes it and does nothing else; before the menu shows, the tap goes through", () => {
    const off = arm();
    expect(send("click")).toBe(true);
    expect(closed).toBe(1);
    off();
    arm(false);
    expect(send("click")).toBe(false);
    expect(closed).toBe(1);
  });

  it("with a mouse a height change, a scroll and a click each close it, and the click goes through", () => {
    H.hover = true;
    arm();
    win.innerHeight = 700;
    send("resize");
    expect(closed).toBe(1);
    send("scroll");
    expect(closed).toBe(2);
    expect(send("click")).toBe(false);
    expect(closed).toBe(3);
  });

  it.each([true, false])("a scroll or a click inside the menu leaves it open (mouse: %s)", (hover) => {
    H.hover = hover;
    arm();
    send("pointerdown", inside);
    send("scroll", inside);
    expect(send("click", inside)).toBe(false);
    expect(closed).toBe(0);
  });

  it("the click is heard in the capture phase, before a row's own handler renders the page and re-arms them", () => {
    const add = vi.spyOn(win, "addEventListener");
    const remove = vi.spyOn(win, "removeEventListener");
    const off = arm();
    expect(add.mock.calls.find(([t]) => t === "click")![2]).toBe(true);
    off();
    // Every listener it added is taken off again, in the same phase.
    const key = (c: unknown[]) => `${c[0]} ${!!c[2]}`;
    expect(remove.mock.calls.map(key).sort()).toEqual(add.mock.calls.map(key).sort());
    for (const type of ["click", "scroll", "contextmenu"]) send(type);
    expect(closed).toBe(0);
  });
});

describe("the menu stays on the screen (review 72775, 2; the study's F2)", () => {
  let grow: () => void;
  let watched: unknown;
  let disconnected: number;
  beforeEach(() => {
    disconnected = 0;
    vi.stubGlobal(
      "ResizeObserver",
      class {
        constructor(cb: () => void) {
          grow = cb;
        }
        observe(el: unknown) {
          watched = el;
        }
        disconnect() {
          disconnected++;
        }
      },
    );
  });
  function open(y: number) {
    const box = { width: 220, height: 272 };
    const el = { getBoundingClientRect: () => box };
    const props = { track: T, x: 300, y, onClose: () => {} };
    draw(TrackContextMenu, props);
    H.slots.find((s) => s.ref)!.ref!.current = el;
    const cleanup = H.layout[0]();
    const style = () => (draw(TrackContextMenu, props)[0].props.style as { left: number; top: number });
    return { box, el, style, cleanup: cleanup as () => void };
  }

  it("two friend rows that arrive late move it up: it stays over the finger, 16 px clear, and on the screen", () => {
    const m = open(600);
    expect(m.style()).toEqual({ left: 162, top: 312 });
    m.box.height += 88;
    expect(watched).toBe(m.el);
    grow();
    expect(m.style()).toEqual({ left: 162, top: 224 });
    expect(m.style().top + m.box.height).toBe(600 - 16);
    m.cleanup();
    expect(disconnected).toBe(1);
  });

  it("an unchanged place keeps the state it had, so nothing renders again", () => {
    open(100);
    const slot = H.slots.find((x) => x.v && typeof x.v === "object" && "top" in x.v)!;
    const placed = slot.v;
    grow();
    expect(placed).toEqual({ left: 162, top: 116 });
    expect(slot.v).toBe(placed);
  });

  it("a menu taller than the screen scrolls inside it", () => {
    const cls = String(draw(TrackContextMenu, { track: T, x: 0, y: 0, onClose: () => {} })[0].props.className).split(" ");
    expect(cls).toEqual(expect.arrayContaining(["max-h-[calc(100dvh-16px)]", "overflow-y-auto", "overscroll-contain"]));
    expect(cls).not.toContain("overflow-hidden");
  });
});

describe("a playlist's menu has Play (the study's F3)", () => {
  function menuOf(props: Record<string, unknown>) {
    H.slots = [];
    const all = { tracks: [T], duplicatePositions: [], ...props };
    const rowEl = draw(TrackList, all).find((e) => e.type === "div" && e.props.onContextMenu)!;
    (rowEl.props.onContextMenu as (e: unknown) => void)({ preventDefault() {}, stopPropagation() {}, clientX: 5, clientY: 5 });
    const menu = draw(TrackList, all).find((e) => e.type === TrackContextMenu)!;
    H.slots = [];
    return draw(TrackContextMenu, menu.props).filter((e) => "label" in e.props && "onClick" in e.props);
  }

  it("its first row is Play from <playlist>, which plays the playlist at the song", async () => {
    const items = menuOf({ playlistId: "p1", playlistName: "Evening" });
    expect(items[0].props.label).toBe(copy("SH24", { name: "Evening" }));
    (items[0].props.onClick as () => void)();
    await vi.advanceTimersByTimeAsync(0);
    expect(H.calls).toEqual([["playFromPlaylistAction", "aaaaaaaaaaaa", "p1", T.uri]]);
  });

  it("control: a list of no playlist has no such row", () => {
    expect(menuOf({})[0].props.label).toBe(copy("SH27"));
  });

  it("the playlist page names the playlist to both of its lists, stored and streamed", () => {
    const page = src("app/(app)/playlists/[id]/page.tsx");
    expect(page.match(/<TrackList\b[^/]*?playlistName=\{\w+\}/g)).toHaveLength(2);
    expect(page).toMatch(/<Tracks [^>]*playlistName=\{name\}/);
  });
});

describe("44 px on the phone (the study's F5)", () => {
  it("tap44 grows the tap area alone, on phones alone", () => {
    const css = src("app/(app)/den.css");
    const phone = css.slice(css.indexOf("@media (max-width: 639.98px)"), css.indexOf("/* ---- Big screens"));
    expect(phone).toMatch(/\.tap44::after \{[^}]*width: max\(100%, 44px\);\s*height: max\(100%, 44px\);/);
    expect(css.match(/\.tap44/g)).toHaveLength(1);
  });

  it.each([
    ["app/(app)/chrome.tsx", 1],
    ["app/(app)/playlists/playlists-grid.tsx", 1],
    ["components/sort-menu.tsx", 2],
    ["app/(app)/home/den-home.tsx", 1],
    ["app/(app)/home/day-cards.tsx", 1],
    ["app/(app)/playlists/[id]/page.tsx", 2],
    ["app/(app)/home/dock.tsx", 1],
    ["components/track-list.tsx", 1],
  ])("%s: each small control has it and is positioned", (file, n) => {
    const uses = src(file).match(/"[^"\n]*\btap44\b[^"\n]*"/g) ?? [];
    expect(uses).toHaveLength(n);
    for (const u of uses) expect(u).toMatch(/\b(relative|absolute)\b/);
  });

  it("the Account and sort menus' rows and the Subtract switch are 44 px tall", () => {
    expect(src("app/(app)/chrome.tsx").match(/"min-h-\[44px\] w-full [^"]*sm:min-h-0"/g)).toHaveLength(2);
    expect(src("components/sort-menu.tsx")).toContain('"min-h-[44px] justify-between gap-6 sm:min-h-0"');
    expect(src("app/(app)/home/dock.tsx")).toMatch(/"h-\[44px\] rounded-lg px-4 [^"]*sm:h-8/);
  });
});

describe("Copy link refused (the study's F7)", () => {
  const URL_ = "https://app.test/api/join/link?t=abc";
  const props = { id: "r", name: "Dev", email: "d@example.invalid", decisions: [], linkable: true };
  const press = async () => {
    const b = draw(RequestRow, props).find((e) => text(e) === copy("AD10", { name: "Dev" }) && e.props.onClick)!;
    (b.props.onClick as () => void)();
    await vi.advanceTimersByTimeAsync(0);
    return draw(RequestRow, props);
  };
  const copyLink = (els: El[]) => els.find((e) => e.props.label === copy("AD19"));

  it("the row shows the address and a Copy link button, and claims no copy", async () => {
    vi.stubGlobal("navigator", { clipboard: { writeText: async () => Promise.reject(new Error("NotAllowedError")) } });
    const els = await press();
    expect(els.some((e) => e.type === "span" && text(e) === URL_)).toBe(true);
    expect(copyLink(els)!.props.text).toBe(URL_);
    expect(text(els[0])).not.toContain(copy("AD11"));
  });

  it("control: an allowed copy says so and shows no address", async () => {
    const wrote: string[] = [];
    vi.stubGlobal("navigator", { clipboard: { writeText: async (t: string) => void wrote.push(t) } });
    const els = await press();
    expect(wrote).toEqual([URL_]);
    expect(copyLink(els)).toBeUndefined();
    expect(text(els[0])).toContain(copy("AD11"));
  });
});
