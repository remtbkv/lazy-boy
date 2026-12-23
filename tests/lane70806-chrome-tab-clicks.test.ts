// Lane 70806 (hand mutants over chrome.tsx's tab reset, since 03ab2108). The tab reset's call sites
// are pinned only by their source text (lanes 70194, 70294, 70298) and isTabResetClick by plain
// objects, so a mark that links somewhere other than Home, an onClick moved to onMouseDown (Enter on
// the current tab stops clearing the search), or a pathname that never equals a tab's href all
// passed the full npm test. This calls the real onClick of the mark and of each tab with
// event-shaped objects and listens on the real bus (subscribeTabReset). It also pins the tab bar's
// prefetching and the arrow keys' focus move, which no test ran.
//
// No DOM environment: DenChrome is called as a plain function with React's hooks stood in, as
// tests/lane70213-chrome-shell does. Stubbed: next/navigation, the logout action, the now-playing
// chip and its context, the uid. No store, fetch or Spotify.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  pathname: "/home",
  prefetched: [] as string[],
  pushes: [] as string[],
}));

vi.mock("react", async (orig) => {
  const real = await orig<typeof import("react")>();
  const run = (fn: () => void | (() => void)) => void fn();
  return {
    ...real,
    useEffect: run,
    useLayoutEffect: run,
    useCallback: (fn: unknown) => fn,
    useRef: (init: unknown) => ({ current: init }),
    useState: (init: unknown) => [init, () => {}],
  };
});
vi.mock("next/navigation", () => ({
  usePathname: () => h.pathname,
  useRouter: () => ({
    prefetch: (href: string) => void h.prefetched.push(href),
    push: (href: string) => void h.pushes.push(href),
  }),
}));
vi.mock("@/app/(app)/actions", () => ({ logout: async () => {} }));
vi.mock("@/components/now-playing", () => ({ NowPlaying: () => null }));
vi.mock("@/components/now-playing-context", () => ({ useNowPlaying: () => ({ playing: null }) }));
vi.mock("@/components/user-context", () => ({ useUid: () => "u70806aaaaaa" }));

const { DenChrome } = await import("@/app/(app)/chrome");
const { subscribeTabReset } = await import("@/lib/tab-reset");

type El = { type: unknown; props: Record<string, unknown> & { children?: unknown } };

function walk(node: unknown, out: El[] = []): El[] {
  if (Array.isArray(node)) for (const n of node) walk(n, out);
  else if (node && typeof node === "object" && "props" in node) {
    const el = node as El;
    out.push(el);
    walk(el.props.children, out);
  }
  return out;
}

let keydown: ((e: Partial<KeyboardEvent>) => void) | null = null;

function stubBrowser() {
  vi.stubGlobal("window", {
    location: { get pathname() { return h.pathname; }, search: "", origin: "http://127.0.0.1:3000" },
    innerWidth: 1280,
    scrollY: 0,
    addEventListener: (type: string, fn: never) => {
      if (type === "keydown") keydown = fn;
    },
    removeEventListener: () => {},
    Image: class {},
  });
  vi.stubGlobal("requestAnimationFrame", () => 0);
  vi.stubGlobal("cancelAnimationFrame", () => {});
  vi.stubGlobal("document", { activeElement: null, querySelector: () => null, addEventListener: () => {}, removeEventListener: () => {} });
}

function mountAt(pathname: string) {
  h.pathname = pathname;
  const els = walk(DenChrome({ name: "Rem", image: null }));
  const mark = els.find((e) => e.props["aria-label"] === "Lazy Boy");
  if (!mark) throw new Error("no mark in DenChrome's tree");
  const tabs = new Map(els.filter((e) => e.props.prefetch !== undefined).map((e) => [e.props.href as string, e]));
  return { mark, tabs };
}

const PLAIN = { button: 0, metaKey: false, ctrlKey: false, shiftKey: false, altKey: false, defaultPrevented: false };

/** The tab resets announced while `fn` runs, in order. */
function resets(fn: () => void): string[] {
  const seen: string[] = [];
  const offs = ["home", "playlists", "friends"].map((t) => subscribeTabReset(t, () => seen.push(t)));
  try {
    fn();
  } finally {
    for (const off of offs) off();
  }
  return seen;
}

const click = (el: El, e: Partial<typeof PLAIN> = {}) => (el.props.onClick as (e: unknown) => void)({ ...PLAIN, ...e });

beforeEach(() => {
  h.prefetched = [];
  h.pushes = [];
  keydown = null;
  stubBrowser();
});
afterEach(() => vi.unstubAllGlobals());

describe("70806: the mark is a Home link and clears Home's search on a plain click", () => {
  it("the mark links to /home", () => {
    expect(mountAt("/home").mark.props.href).toBe("/home");
  });

  it("a plain click on the mark on /home announces the Home reset once", () => {
    const { mark } = mountAt("/home");
    expect(resets(() => click(mark))).toEqual(["home"]);
  });

  it("a Cmd, Ctrl, Shift or Alt click, a middle click or a handled click on the mark announces nothing", () => {
    const { mark } = mountAt("/home");
    for (const e of [{ metaKey: true }, { ctrlKey: true }, { shiftKey: true }, { altKey: true }, { button: 1 }, { defaultPrevented: true }]) {
      expect(resets(() => click(mark, e)), JSON.stringify(e)).toEqual([]);
    }
  });

  it("control: a plain click on the mark off Home announces nothing (the link navigates)", () => {
    expect(resets(() => click(mountAt("/playlists").mark))).toEqual([]);
  });
});

describe("70806: a plain click on the tab you are on announces that tab's reset once", () => {
  it("Home on /home and Playlists on /playlists", () => {
    expect(resets(() => click(mountAt("/home").tabs.get("/home")!))).toEqual(["home"]);
    expect(resets(() => click(mountAt("/playlists").tabs.get("/playlists")!))).toEqual(["playlists"]);
  });

  it("a Cmd, Ctrl, Shift or Alt click, a middle click or a handled click on the current tab announces nothing", () => {
    const tab = mountAt("/playlists").tabs.get("/playlists")!;
    for (const e of [{ metaKey: true }, { ctrlKey: true }, { shiftKey: true }, { altKey: true }, { button: 1 }, { defaultPrevented: true }]) {
      expect(resets(() => click(tab, e)), JSON.stringify(e)).toEqual([]);
    }
  });

  it("controls: another tab, and Playlists on a playlist's own page, announce nothing", () => {
    expect(resets(() => click(mountAt("/home").tabs.get("/playlists")!))).toEqual([]);
    expect(resets(() => click(mountAt("/playlists/37i9dQZF1DXcBWIGoYBM5M").tabs.get("/playlists")!))).toEqual([]);
  });
});

describe("70806: the tab bar's prefetching and the arrow keys' focus", () => {
  // Lane 71799's C5 (pending Rem: 71782 For Rem 3) replaced the mount prefetch this test first pinned: a tab Link
  // waits at prefetch false and is set to true, the full route, once a pointer, a touch or focus reaches it.
  // tests/lane71799-c5-tab-prefetch.test.ts renders that switch; this keeps the mount half and the three handlers.
  it("no tab route is prefetched on mount, and each tab Link asks for its route when reached for", () => {
    const { tabs } = mountAt("/home");
    expect(h.prefetched).toEqual([]);
    expect([...tabs.keys()]).toEqual(["/home", "/playlists", "/friends"]);
    for (const [href, el] of tabs) {
      expect(el.props.prefetch, href).toBe(false);
      for (const on of ["onMouseEnter", "onTouchStart", "onFocus"]) expect(typeof el.props[on], `${href} ${on}`).toBe("function");
    }
  });

  it("ArrowRight on Home moves DOM focus to the Playlists tab", () => {
    const { tabs } = mountAt("/home");
    const focused: string[] = [];
    for (const [href, el] of tabs) (el.props.ref as (n: unknown) => void)({ focus: () => void focused.push(href) });
    keydown!({ key: "ArrowRight", defaultPrevented: false, preventDefault: () => {} });
    expect(h.pushes).toEqual(["/playlists"]);
    expect(focused).toEqual(["/playlists"]);
  });
});
