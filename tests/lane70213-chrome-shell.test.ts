// Lane 70213 (hand mutants over the app chrome). src/app/(app)/chrome.tsx's arrow-key tab switcher,
// its phone scroll-hide, the sign-out form's uid and the avatar ring's late tint are reached by no
// test that runs them: the existing ones read the form's calls out of the source (lanes 8339, 8372)
// or render the static markup (lane 8570). The repo has no DOM test environment, so this calls the
// components as plain functions with React's hooks stood in (useEffect and useLayoutEffect run at
// once, useRef and useState hold their initial value), as tests/lane70252-timezone-cookie-sign does,
// with a stub window and document. Stubbed: next/navigation, the logout action, the now-playing chip
// and its context, the two sign-out clears. No store, fetch or Spotify.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  pathname: "/home",
  pushes: [] as string[],
  playing: null as null | { isPlaying: boolean },
  cleanups: [] as (() => void)[],
  setters: [] as unknown[],
  uid: "u70213aaaaaa",
  cleared: [] as string[],
  stored: [] as string[],
  nullRef: null as unknown,
}));

vi.mock("react", async (orig) => {
  const real = await orig<typeof import("react")>();
  const run = (fn: () => void | (() => void)) => {
    const c = fn();
    if (typeof c === "function") h.cleanups.push(c);
  };
  return {
    ...real,
    useEffect: run,
    useLayoutEffect: run,
    useCallback: (fn: unknown) => fn,
    useRef: (init: unknown) => ({ current: init === null && h.nullRef ? h.nullRef : init }),
    useState: (init: unknown) => [init, (v: unknown) => void h.setters.push(v)],
  };
});
vi.mock("next/navigation", () => ({
  usePathname: () => h.pathname,
  useRouter: () => ({ prefetch: () => {}, push: (href: string) => void h.pushes.push(href), replace: (href: string) => void h.pushes.push(`replace ${href}`) }),
}));
vi.mock("@/app/(app)/actions", () => ({ logout: async () => {} }));
vi.mock("@/components/now-playing", () => ({ NowPlaying: () => null }));
vi.mock("@/components/now-playing-context", () => ({ useNowPlaying: () => ({ playing: h.playing }) }));
vi.mock("@/components/user-context", () => ({ useUid: () => h.uid }));
vi.mock("@/lib/user-storage", async (orig) => {
  const real = await orig<typeof import("@/lib/user-storage")>();
  return { ...real, clearThisBrowser: (uid: string) => void h.cleared.push(uid) };
});
vi.mock("@/lib/search-cache", () => ({
  idbKV: (uid: string) => ({ uid }),
  clearStored: async (kv: { uid: string }) => void h.stored.push(kv.uid),
}));

const { DenChrome } = await import("@/app/(app)/chrome");

type El = { type: unknown; props: Record<string, unknown> & { children?: unknown } };

function walk(node: unknown, out: El[] = []): El[] {
  if (Array.isArray(node)) for (const n of node) walk(n, out);
  else if (node && typeof node === "object" && "props" in node) {
    const el = node as El;
    out.push(el);
    walk(el.props.children, out);
    if (el.props.render) walk(el.props.render, out);
  }
  return out;
}

let keydown: ((e: Partial<KeyboardEvent>) => void) | null = null;
let scrollHandler: (() => void) | null = null;
let rafs: (() => void)[] = [];

function stubWindow(width: number, scrollY = 0) {
  const win = {
    location: { get pathname() { return h.pathname; }, search: "", origin: "http://127.0.0.1:3000" },
    innerWidth: width,
    scrollY,
    addEventListener: (type: string, fn: never) => {
      if (type === "keydown") keydown = fn;
      if (type === "scroll") scrollHandler = fn;
    },
    removeEventListener: () => {},
    Image: class {},
  };
  vi.stubGlobal("window", win);
  vi.stubGlobal("requestAnimationFrame", (cb: () => void) => (rafs.push(cb), rafs.length));
  vi.stubGlobal("cancelAnimationFrame", () => {});
  return win;
}

function stubDocument(active: Partial<HTMLElement> | null = null, dialog = false) {
  vi.stubGlobal("document", {
    addEventListener: () => {},
    removeEventListener: () => {},
    activeElement: active,
    querySelector: (sel: string) => (sel === '[role="dialog"]' && dialog ? {} : null),
  });
}

function mountAt(pathname: string) {
  h.pathname = pathname;
  return DenChrome({ name: "Rem", image: null });
}

const press = (key: string, mods: Partial<KeyboardEvent> = {}) => {
  let prevented = false;
  keydown!({ key, defaultPrevented: false, preventDefault: () => void (prevented = true), ...mods });
  return prevented;
};

beforeEach(() => {
  h.pushes = [];
  h.setters = [];
  h.cleanups = [];
  h.cleared = [];
  h.stored = [];
  h.playing = null;
  keydown = null;
  scrollHandler = null;
  rafs = [];
});
afterEach(() => vi.unstubAllGlobals());

describe("70213: chrome.tsx arrow keys move between the tabs", () => {
  it("ArrowRight on Home goes to Playlists, ArrowLeft on Home goes nowhere", () => {
    stubWindow(1280);
    stubDocument();
    mountAt("/home");
    expect(press("ArrowRight")).toBe(true);
    // Lane 71710: production moves each press from the last press's choice (lib/tab-nav.ts), so
    // the second press starts from a fresh mount on Home.
    mountAt("/home");
    press("ArrowLeft");
    expect(h.pushes).toEqual(["/playlists"]);
  });

  it("on a playlist's own page (/playlists/<id>) the arrows move from Playlists", () => {
    stubWindow(1280);
    stubDocument();
    mountAt("/playlists/37i9dQZF1DXcBWIGoYBM5M");
    press("ArrowLeft");
    mountAt("/playlists/37i9dQZF1DXcBWIGoYBM5M"); // lane 71710: a fresh mount, as above
    press("ArrowRight");
    expect(h.pushes).toEqual(["/home", "/friends"]);
  });

  it("ArrowRight on the last tab (Friends) goes nowhere and does not throw", () => {
    stubWindow(1280);
    stubDocument();
    mountAt("/friends");
    expect(() => press("ArrowRight")).not.toThrow();
    expect(h.pushes).toEqual([]);
  });

  it("on /usage (not a tab) the arrows belong to the page", () => {
    stubWindow(1280);
    stubDocument();
    mountAt("/usage");
    expect(press("ArrowRight")).toBe(false);
    expect(h.pushes).toEqual([]);
  });

  it("typing in an input, a textarea or a contenteditable keeps the arrows for the caret", () => {
    stubWindow(1280);
    for (const el of [
      { tagName: "INPUT", isContentEditable: false },
      { tagName: "TEXTAREA", isContentEditable: false },
      { tagName: "DIV", isContentEditable: true },
    ]) {
      stubDocument(el);
      mountAt("/home");
      press("ArrowRight");
    }
    expect(h.pushes).toEqual([]);
  });

  it("an open dialog keeps the arrows", () => {
    stubWindow(1280);
    stubDocument(null, true);
    mountAt("/home");
    press("ArrowRight");
    expect(h.pushes).toEqual([]);
  });

  it("each modifier (Shift, Alt, Ctrl, Meta) leaves the key to the browser", () => {
    stubWindow(1280);
    stubDocument();
    mountAt("/home");
    for (const m of ["shiftKey", "altKey", "ctrlKey", "metaKey"]) press("ArrowRight", { [m]: true });
    expect(h.pushes).toEqual([]);
  });
});

describe("70213: chrome.tsx phone scroll-hide", () => {
  // The header is DenChrome's one ref that starts null: hand it a styled element.
  function mountWithHeader(width: number) {
    const win = stubWindow(width);
    stubDocument();
    const header = { style: { transform: "unset" } };
    h.nullRef = header;
    try {
      mountAt("/playlists");
    } finally {
      h.nullRef = null;
    }
    return { win, header };
  }
  const scrollTo = (win: { scrollY: number }, y: number) => {
    win.scrollY = y;
    scrollHandler!();
    rafs.shift()!();
  };

  it("at exactly 640px wide (Tailwind's sm) the bar never hides", () => {
    const { win, header } = mountWithHeader(640);
    scrollTo(win, 400);
    expect(header.style.transform).toBe("");
  });

  it("control: at 639px a 400px scroll down slides the bar fully away", () => {
    const { win, header } = mountWithHeader(639);
    scrollTo(win, 400);
    expect(header.style.transform).toBe("translate3d(0, -100.0%, 0)");
  });

  it("on a phone, scrolling down 8px from the top keeps the bar fully shown", () => {
    const { win, header } = mountWithHeader(390);
    scrollTo(win, 8);
    expect(header.style.transform).toBe("translate3d(0, 0.0%, 0)");
    // control: past the 8px lock, 60px further down slides it half away
    scrollTo(win, 68);
    expect(header.style.transform).toBe("translate3d(0, -50.0%, 0)");
  });
});

describe("70213: chrome.tsx account menu", () => {
  function accountMenu(image: string | null) {
    const tree = mountAt("/home");
    const el = walk(tree).find((e) => typeof e.type === "function" && (e.type as { name: string }).name === "AccountMenu");
    if (!el) throw new Error("no AccountMenu in DenChrome's tree");
    return (el.type as (p: unknown) => unknown)({ ...el.props, image });
  }

  it("the sign-out form clears this browser and the search copy under the page user's uid", () => {
    stubWindow(1280);
    stubDocument();
    const form = walk(accountMenu(null)).find((e) => e.type === "form");
    (form!.props.onSubmit as () => void)();
    expect(h.cleared).toEqual([h.uid]);
    expect(h.stored).toEqual([h.uid]);
  });

  // Lane 71650, finding 71359-4: the avatar enlarges on hover only (chrome.tsx's "enlarging on
  // hover"). useState hands back its initial value here, so `hover` is false: the avatar at rest.
  it("at rest (not hovered) the avatar sits at scale(1) with the 2px ring", () => {
    stubWindow(1280);
    stubDocument();
    const span = walk(accountMenu(null)).find(
      (e) => e.type === "span" && walk(e.props.children).some((c) => (c.type as { name?: string })?.name === "Avatar"),
    );
    const style = span!.props.style as { transform: string; boxShadow: string };
    expect(style.transform).toBe("scale(1)");
    expect(style.boxShadow).toBe("0 0 0 2px rgb(150, 150, 158)");
  });

  it("an avatar tint that lands after the image changed (effect cleaned up) is dropped", () => {
    const win = stubWindow(1280);
    const images: { onload?: () => void; src?: string }[] = [];
    win.Image = class {
      onload?: () => void;
      constructor() {
        images.push(this);
      }
    } as never;
    const writes: string[] = [];
    vi.stubGlobal("sessionStorage", { getItem: () => null, setItem: (k: string) => void writes.push(k) });
    const pixel = [200, 100, 50, 255];
    vi.stubGlobal("document", {
    addEventListener: () => {},
    removeEventListener: () => {},
      activeElement: null,
      querySelector: () => null,
      createElement: () => ({
        getContext: () => ({ drawImage: () => {}, getImageData: () => ({ data: pixel }) }),
      }),
    });
    accountMenu("https://i.scdn.co/image/a");
    for (const c of h.cleanups.splice(0)) c();
    h.setters = [];
    images[0].onload!();
    expect(h.setters).toEqual([]);
    expect(writes).toEqual([]);
  });

  it("control: a tint that lands while the image is current is set and cached under the user's name", () => {
    const win = stubWindow(1280);
    const images: { onload?: () => void }[] = [];
    win.Image = class {
      onload?: () => void;
      constructor() {
        images.push(this);
      }
    } as never;
    const writes: string[] = [];
    vi.stubGlobal("sessionStorage", { getItem: () => null, setItem: (k: string) => void writes.push(k) });
    vi.stubGlobal("document", {
    addEventListener: () => {},
    removeEventListener: () => {},
      activeElement: null,
      querySelector: () => null,
      createElement: () => ({
        getContext: () => ({ drawImage: () => {}, getImageData: () => ({ data: [200, 100, 50, 255] }) }),
      }),
    });
    accountMenu("https://i.scdn.co/image/a");
    h.setters = [];
    images[0].onload!();
    expect(h.setters).toEqual(["rgb(200, 100, 50)"]);
    expect(writes).toEqual([`lb-ring:@${h.uid}https://i.scdn.co/image/a`]);
  });
});
