// Lane 72722 (Rem's call Q6 A, Dec 23, 2026; queue 7912-3): tapping the search pill on a phone
// keeps the scroll position on every page. search-island.tsx's focus handler re-pinned the window
// to the top for 700 ms to cancel Safari's focus pan, so a Playlists grid scrolled down jumped to
// its first row. It now re-pins to where the page was when the pill was tapped.
// Harness: lane 70213's (SearchIsland called as a function with React's hooks stood in).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  phone: false,
  states: [] as unknown[], // per useState call, in order: progress, travel, focused
  refs: [] as unknown[], // per useRef call, in order: wrapRef, inputRef, blurTimer
  setters: [] as [number, unknown][],
  sub: null as null | ((cb: () => void) => () => void), // lane 71650 (71359-3): the store's subscribe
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
    useSyncExternalStore: (sub: (cb: () => void) => () => void) => {
      h.sub = sub;
      return h.phone;
    },
  };
});

const { SearchIsland } = await import("@/app/(app)/search-island");

type El = { type: unknown; props: Record<string, unknown> & { children?: unknown } };
function walk(node: unknown, out: El[] = []): El[] {
  if (Array.isArray(node)) for (const n of node) walk(n, out);
  else if (node && typeof node === "object" && "props" in node) {
    out.push(node as El);
    walk((node as El).props.children, out);
  }
  return out;
}

const rafs: (() => void)[] = [];
afterEach(() => {
  vi.unstubAllGlobals();
  rafs.length = 0;
});

function stubPhone(scrollX: number, scrollY: number) {
  const to: [number, number][] = [];
  vi.stubGlobal("window", {
    scrollX,
    scrollY,
    addEventListener: () => {},
    removeEventListener: () => {},
    matchMedia: () => ({ matches: true }),
    scrollTo: (x: number, y: number) => void to.push([x, y]),
  });
  vi.stubGlobal("document", { documentElement: { scrollTop: scrollY } });
  vi.stubGlobal("requestAnimationFrame", (cb: () => void) => (rafs.push(cb), rafs.length));
  vi.stubGlobal("cancelAnimationFrame", () => {});
  vi.stubGlobal("getComputedStyle", () => ({ bottom: "20px" }));
  return to;
}

describe("72722 Q6: the pill's focus keeps the page where it was", () => {
  it("a page scrolled to 900 px stays at 900 px through the keyboard's rise", () => {
    h.phone = true;
    h.states = [];
    h.refs = [];
    const to = stubPhone(0, 900);
    const tree = SearchIsland({ query: "", onQuery: () => {}, placeholder: "Search" });
    const input = walk(tree).find((e) => e.type === "input")!;
    (input.props.onFocus as () => void)();
    // Safari's pan moves the page; the pin's frames run through it.
    for (let i = 0; i < 5 && rafs.length; i++) rafs.shift()!();
    expect(to.length).toBeGreaterThan(0);
    expect(to.every(([x, y]) => x === 0 && y === 900)).toBe(true);
  });
});
