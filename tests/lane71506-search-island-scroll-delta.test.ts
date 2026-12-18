// Lane 71506 (findings 71359-1 and 71359-2). tests/lane70213-search-island.test.ts reads one scroll
// per case and never reads the island's root style, so two mutants of src/app/(app)/search-island.tsx
// passed it: dropping `last = y;` (every delta then counts from the mount position, so the pill does
// not come back on scroll UP until the 48px top lock) and negating the transform's `topDocked` test
// (the undocked pill never slides off, the phone's top-docked pill moves while typed in). Same harness
// as lane 70213: SearchIsland called as a plain function with React's hooks stood in. No store, fetch
// or Spotify.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  phone: false,
  states: [] as unknown[], // per useState call, in order: progress, travel, focused
  refs: [] as unknown[], // per useRef call, in order: wrapRef, inputRef, blurTimer
  setters: [] as [number, unknown][],
}));

vi.mock("react", async (orig) => {
  const real = await orig<typeof import("react")>();
  let s = 0;
  let r = 0;
  return {
    ...real,
    useEffect: (fn: () => void) => void fn(),
    useRef: (init: unknown) => {
      const i = r++ % 3;
      return { current: h.refs[i] ?? init };
    },
    useState: (init: unknown) => {
      const i = s++ % 3;
      return [h.states[i] ?? init, (v: unknown) => void h.setters.push([i, v])];
    },
    useSyncExternalStore: () => h.phone,
  };
});

const { SearchIsland } = await import("@/app/(app)/search-island");

type El = { type: unknown; props: Record<string, unknown> & { children?: unknown } };

let scroll: (() => void) | null = null;
let rafs: (() => void)[] = [];
function stubWindow(scrollY: number) {
  const win = {
    scrollY,
    addEventListener: (type: string, fn: () => void) => {
      if (type === "scroll") scroll = fn;
    },
    removeEventListener: () => {},
    matchMedia: () => ({ matches: false }),
  };
  vi.stubGlobal("window", win);
  vi.stubGlobal("document", { documentElement: { scrollTop: 0 } });
  vi.stubGlobal("requestAnimationFrame", (cb: () => void) => (rafs.push(cb), rafs.length));
  vi.stubGlobal("cancelAnimationFrame", () => {});
  vi.stubGlobal("getComputedStyle", () => ({ bottom: "20px" }));
  return win;
}

function island(props: Partial<Parameters<typeof SearchIsland>[0]> = {}) {
  return SearchIsland({ query: "", onQuery: () => {}, placeholder: "Search", ...props }) as unknown as El;
}
/** Scroll the stub window to `y` and run the one coalesced read it queues. */
function scrollTo(win: { scrollY: number }, y: number) {
  win.scrollY = y;
  scroll!();
  rafs.shift()!();
}
/** The progress updates (useState #0) the scroll handler produced, applied to `p`. */
const progressFrom = (p: number) =>
  h.setters.filter(([i]) => i === 0).map(([, v]) => (v as (p: number) => number)(p));
const transform = (root: El) => (root.props.style as { transform?: string }).transform;

beforeEach(() => {
  h.phone = false;
  h.states = [];
  h.refs = [];
  h.setters = [];
  scroll = null;
  rafs = [];
});
afterEach(() => {
  vi.unstubAllGlobals();
});

describe("71506: each scroll delta counts from the previous read (71359-1)", () => {
  it("from 100, down to 200 then up to 150: the second read takes 0.5 back to 0.25", () => {
    const win = stubWindow(100);
    island();
    h.setters = [];
    scrollTo(win, 200);
    expect(progressFrom(0)).toEqual([0.5]);
    h.setters = [];
    scrollTo(win, 150);
    expect(progressFrom(0.5)).toEqual([0.25]);
  });

  it("mounted at the top, down to 500 then up 50px: the hidden pill starts coming back", () => {
    const win = stubWindow(0);
    island();
    h.setters = [];
    scrollTo(win, 500);
    expect(progressFrom(0)).toEqual([1]);
    h.setters = [];
    scrollTo(win, 450);
    expect(progressFrom(1)).toEqual([0.75]);
  });
});

describe("71506: the root transform (71359-2)", () => {
  it("desktop at progress 0.5 slides the pill half its 92px travel down", () => {
    stubWindow(0);
    h.states = [0.5];
    expect(transform(island())).toBe("translate3d(0, 46px, 0)");
  });

  it("phone in a search mode (stayDocked): the top-docked pill takes no hide travel", () => {
    stubWindow(0);
    h.phone = true;
    h.states = [0.5];
    const root = island({ stayDocked: true });
    expect(root.props.className).toContain("top-2");
    expect(transform(root)).toBeUndefined();
  });
});
