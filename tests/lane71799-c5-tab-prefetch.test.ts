// Lane 71799, lane 71782's C5 (pending Rem: 71782 For Rem 3): the chrome prefetches a tab when the user reaches for
// it, not at mount. Before, every open prefetched all three tabs' full routes in its first second (router.prefetch
// for each at mount, and prefetch={true} on each tab link, which Next fetches as soon as the link is on screen).
// Known answers: (1) mounting the chrome calls router.prefetch for nothing and leaves every tab link, and the mark,
// at prefetch={false}; (2) a pointer resting on a tab, a finger touching it or focus reaching it sets that tab's link
// (and, for Home, the mark) to prefetch={true}, the full route, and no other; (3) an arrow key's move pushes the next
// tab and sets its neighbors to prefetch.
// Harness: DenChrome called as a function with React's useEffect, useRef, useState and useCallback stubbed (effects collected and
// run by hand, state in slots kept across renders), next/navigation, next/link, the now-playing parts and the UI kit
// mocked, as tests/lane71799-c7-root-home.test.ts does.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const H = vi.hoisted(() => ({
  path: "/home",
  pushed: [] as string[],
  prefetched: [] as string[],
  effects: [] as (() => void | (() => void))[],
  listeners: new Map<string, ((e: unknown) => void)[]>(),
  state: [] as unknown[],
  si: 0,
}));

vi.mock("react", async (orig) => {
  const real = await orig<typeof import("react")>();
  return {
    ...real,
    useEffect: (fn: () => void | (() => void)) => {
      H.effects.push(fn);
    },
    useRef: (init: unknown) => ({ current: init }),
    useCallback: (fn: unknown) => fn,
    useState: (init: unknown) => {
      const k = H.si++;
      if (!(k in H.state)) H.state[k] = typeof init === "function" ? (init as () => unknown)() : init;
      return [H.state[k], (u: unknown) => (H.state[k] = typeof u === "function" ? (u as (p: unknown) => unknown)(H.state[k]) : u)];
    },
  };
});
vi.mock("next/navigation", () => ({
  usePathname: () => H.path,
  useRouter: () => ({ push: (h: string) => H.pushed.push(h), replace: () => {}, prefetch: (h: string) => H.prefetched.push(h) }),
}));
vi.mock("next/link", () => ({ default: (p: unknown) => p }));
vi.mock("../src/app/(app)/actions", () => ({ logout: async () => {} }));
vi.mock("@/components/now-playing", () => ({ NowPlaying: () => null }));
vi.mock("@/components/now-playing-context", () => ({ useNowPlaying: () => ({ playing: null }) }));
vi.mock("@/components/ui/avatar", () => ({ Avatar: () => null, AvatarFallback: () => null, AvatarImage: () => null }));
vi.mock("@/components/ui/dropdown-menu", () => ({
  DropdownMenu: () => null,
  DropdownMenuContent: () => null,
  DropdownMenuItem: () => null,
  DropdownMenuSeparator: () => null,
  DropdownMenuTrigger: () => null,
}));
vi.mock("@/components/ui/button", () => ({ Button: () => null }));
vi.mock("@/components/user-context", () => ({ useUid: () => "u-test" }));
vi.mock("@/lib/search-cache", () => ({ clearStored: async () => {}, idbKV: async () => {} }));
vi.mock("@/lib/user-storage", () => ({
  clearThisBrowser: async () => {},
  markLeaving: () => {},
  userStorageName: (u: string, p: string) => p + u,
}));
vi.mock("@/lib/tab-reset", () => ({ announceTabReset: () => {}, isTabResetClick: () => false }));

type Props = Record<string, unknown> & { children?: unknown; href?: string; prefetch?: unknown };
function walk(node: unknown, out: Props[] = []): Props[] {
  if (Array.isArray(node)) node.forEach((n) => walk(n, out));
  else if (node && typeof node === "object" && "props" in node) {
    const p = (node as { props: Props }).props;
    out.push(p);
    walk(p.children, out);
  }
  return out;
}

/** One render of the chrome; effects run only on the first (mount). */
async function render(mount = false) {
  H.si = 0;
  H.effects = [];
  const { DenChrome } = await import("../src/app/(app)/chrome");
  const tree = DenChrome({ name: "Tester", image: null });
  if (mount) for (const fn of H.effects) fn();
  const links = walk(tree).filter((p) => typeof p.href === "string");
  const tab = (href: string) => links.find((p) => p.href === href && p["aria-label"] === undefined)!;
  const mark = links.find((p) => p["aria-label"] === "Lazy Boy")!;
  return { links, tab, mark };
}

const prefetchOf = (r: Awaited<ReturnType<typeof render>>) => ({
  mark: r.mark.prefetch,
  home: r.tab("/home").prefetch,
  playlists: r.tab("/playlists").prefetch,
  friends: r.tab("/friends").prefetch,
});

beforeEach(() => {
  H.path = "/home";
  H.pushed = [];
  H.prefetched = [];
  H.state = [];
  H.listeners = new Map();
  const on = (t: string, fn: (e: unknown) => void) => H.listeners.set(t, [...(H.listeners.get(t) ?? []), fn]);
  vi.stubGlobal("window", {
    addEventListener: on,
    removeEventListener: () => {},
    // The address bar: since main's tab-nav (lib/tab-nav.ts) the chrome reads the route on screen from it at a press.
    location: {
      get pathname() {
        return H.path;
      },
      search: "",
      origin: "http://127.0.0.1:3000",
    },
    scrollY: 0,
    innerWidth: 1200,
  });
  vi.stubGlobal("document", { activeElement: null, querySelector: () => null, addEventListener: on, removeEventListener: () => {} });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("C5: a tab is prefetched when reached for, not at mount", () => {
  it("mounting the chrome prefetches no tab", async () => {
    const r = await render(true);
    expect(H.prefetched).toEqual([]);
    expect(prefetchOf(r)).toEqual({ mark: false, home: false, playlists: false, friends: false });
  });

  it("a pointer, a touch or focus on a tab prefetches that tab's full route, and only that one", async () => {
    let r = await render(true);
    (r.tab("/playlists").onMouseEnter as () => void)();
    r = await render();
    expect(prefetchOf(r)).toEqual({ mark: false, home: false, playlists: true, friends: false });
    (r.tab("/friends").onTouchStart as () => void)();
    r = await render();
    expect(prefetchOf(r)).toEqual({ mark: false, home: false, playlists: true, friends: true });
    (r.tab("/home").onFocus as () => void)();
    r = await render();
    expect(prefetchOf(r)).toEqual({ mark: true, home: true, playlists: true, friends: true });
    expect(H.prefetched).toEqual([]);
  });

  it("an arrow key's move pushes the next tab and prefetches its neighbors", async () => {
    H.path = "/home";
    await render(true);
    const ev = { key: "ArrowRight", defaultPrevented: false, metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, preventDefault() {} };
    for (const fn of H.listeners.get("keydown") ?? []) fn(ev);
    expect(H.pushed).toEqual(["/playlists"]);
    const r = await render();
    expect(prefetchOf(r)).toEqual({ mark: true, home: true, playlists: false, friends: true });
  });
});
