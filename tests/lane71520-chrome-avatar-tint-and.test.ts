// Lane 71520, findings 71359-5 and 71359-6. src/app/(app)/chrome.tsx's AccountMenu: the avatar ring
// tint loads the profile image (img.src = image) and averages a 16x16 read of it
// (ctx.getImageData(0, 0, s, s)), and hovering the account wrapper opens the menu after 180 ms
// (setTimeout(() => setMenuOpen(true), 180)). tests/lane70213-chrome-shell.test.ts fires the
// image's onload by hand, stubs getImageData without reading its arguments and never hovers the
// wrapper, so dropping the src write, swapping the read's arguments or opening with false all
// passed it. Same harness as lane 70213: the components are called as plain functions with React's
// hooks stood in (effects run at once, useState's setter records into h.setters), with a stub
// window and document. Here the stub Image fires onload only when its src is set, and getImageData
// throws on a zero-sized read as a canvas does (IndexSizeError). No store, fetch or Spotify.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  cleanups: [] as (() => void)[],
  setters: [] as unknown[],
  uid: "u71520aaaaaa",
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
    useRef: (init: unknown) => ({ current: init }),
    useState: (init: unknown) => [init, (v: unknown) => void h.setters.push(v)],
  };
});
vi.mock("next/navigation", () => ({
  usePathname: () => "/home",
  useRouter: () => ({ prefetch: () => {}, push: () => {} }),
}));
vi.mock("@/app/(app)/actions", () => ({ logout: async () => {} }));
vi.mock("@/components/now-playing", () => ({ NowPlaying: () => null }));
vi.mock("@/components/now-playing-context", () => ({ useNowPlaying: () => ({ playing: null }) }));
vi.mock("@/components/user-context", () => ({ useUid: () => h.uid }));
vi.mock("@/lib/search-cache", () => ({ idbKV: (uid: string) => ({ uid }), clearStored: async () => {} }));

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

const IMAGE = "https://i.scdn.co/image/a";
let srcs: string[] = [];
let reads: number[][] = [];
let storageWrites: string[] = [];

function stubEnv() {
  vi.stubGlobal("window", {
    location: { pathname: "/home", search: "", origin: "http://127.0.0.1:3000" },
    innerWidth: 1280,
    scrollY: 0,
    addEventListener: () => {},
    removeEventListener: () => {},
    // A browser loads the image once src is set and then calls onload; this stub does the same,
    // so an effect that never sets src never gets a tint.
    Image: class {
      onload: (() => void) | null = null;
      crossOrigin = "";
      set src(url: string) {
        srcs.push(url);
        this.onload?.();
      }
    },
  });
  vi.stubGlobal("requestAnimationFrame", () => 0);
  vi.stubGlobal("cancelAnimationFrame", () => {});
  vi.stubGlobal("sessionStorage", { getItem: () => null, setItem: (k: string) => void storageWrites.push(k) });
  vi.stubGlobal("document", {
    addEventListener: () => {},
    removeEventListener: () => {},
    activeElement: null,
    querySelector: () => null,
    createElement: () => ({
      getContext: () => ({
        drawImage: () => {},
        getImageData: (sx: number, sy: number, sw: number, sh: number) => {
          reads.push([sx, sy, sw, sh]);
          // A canvas throws IndexSizeError on a zero-sized read.
          if (sw === 0 || sh === 0) throw new Error("IndexSizeError");
          return { data: Array.from({ length: sw * sh }, () => [200, 100, 50, 255]).flat() };
        },
      }),
    }),
  });
}

function accountMenu(image: string | null) {
  const tree = DenChrome({ name: "Rem", image: null });
  const el = walk(tree).find((e) => typeof e.type === "function" && (e.type as { name: string }).name === "AccountMenu");
  if (!el) throw new Error("no AccountMenu in DenChrome's tree");
  return (el.type as (p: unknown) => unknown)({ ...el.props, image });
}

beforeEach(() => {
  h.cleanups = [];
  h.setters = [];
  srcs = [];
  reads = [];
  storageWrites = [];
  stubEnv();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("AccountMenu avatar ring tint (71359-5)", () => {
  it("loads the profile image, reads the full 16x16 canvas and sets the averaged tint", () => {
    accountMenu(IMAGE);
    expect(srcs).toEqual([IMAGE]);
    expect(reads).toEqual([[0, 0, 16, 16]]);
    expect(h.setters).toContain("rgb(200, 100, 50)");
    expect(storageWrites).toEqual([`lb-ring:@${h.uid}${IMAGE}`]);
  });

  it("control: no image means no load, no read and the gray fallback stays", () => {
    accountMenu(null);
    expect(srcs).toEqual([]);
    expect(reads).toEqual([]);
    expect(h.setters).toEqual([]);
  });
});

describe("AccountMenu hover-open (71359-6)", () => {
  function wrapper() {
    const tree = accountMenu(null);
    const div = walk(tree).find((e) => e.type === "div" && typeof e.props.onMouseEnter === "function");
    if (!div) throw new Error("no hover wrapper div in AccountMenu");
    return div;
  }

  it("hovering the account wrapper opens the menu after 180 ms", () => {
    vi.useFakeTimers();
    const div = wrapper();
    h.setters = [];
    (div.props.onMouseEnter as () => void)();
    vi.advanceTimersByTime(179);
    expect(h.setters).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(h.setters).toEqual([true]);
  });

  it("lane 72784 (review 72782, 3): without a mouse the mouseenter a tap sends opens nothing", () => {
    vi.useFakeTimers();
    vi.stubGlobal("window", Object.assign(Object.create(window), { matchMedia: () => ({ matches: false }) }));
    const div = wrapper();
    h.setters = [];
    (div.props.onMouseEnter as () => void)();
    vi.advanceTimersByTime(1000);
    expect(h.setters).toEqual([]);
  });

  it("leaving before 180 ms cancels the open and closes after 150 ms", () => {
    vi.useFakeTimers();
    const div = wrapper();
    h.setters = [];
    (div.props.onMouseEnter as () => void)();
    vi.advanceTimersByTime(100);
    (div.props.onMouseLeave as () => void)();
    vi.advanceTimersByTime(1000);
    expect(h.setters).toEqual([false]);
  });
});
