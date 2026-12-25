// Lane 70213 (hand mutants over the client shell). src/app/(app)/search-island.tsx, the bottom
// search pill on Home and Playlists, is imported by no test that runs it (lane 70174 mocks it out).
// The repo has no DOM test environment, so this calls SearchIsland as a plain function with React's
// hooks stood in (useEffect runs at once, useRef and useState hand back what each case sets,
// useSyncExternalStore answers "phone" or not), as tests/lane70252-timezone-cookie-sign does, and
// walks the returned element tree for the pill, its input and its buttons. No store, fetch or
// Spotify.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { copy } from "./copy-text";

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
  const calls = { query: [] as string[], focus: [] as boolean[], keyboard: [] as boolean[] };
  const tree = SearchIsland({
    query: "",
    onQuery: (v) => void calls.query.push(v),
    onFocusChange: (f) => void calls.focus.push(f),
    onKeyboardChange: (u) => void calls.keyboard.push(u),
    placeholder: "Search",
    ...props,
  });
  return { tree, els: walk(tree), calls };
}
const button = (els: El[], label: string) => els.find((e) => e.type === "button" && e.props["aria-label"] === label);
const rootClass = (tree: unknown) => (tree as El).props.className as string;
/** The progress updates (useState #0) the scroll handler produced, applied to `p`. */
const progressFrom = (p: number) =>
  h.setters.filter(([i]) => i === 0).map(([, v]) => (v as (p: number) => number)(p));

beforeEach(() => {
  h.phone = false;
  h.states = [];
  h.refs = [];
  h.setters = [];
  h.sub = null;
  scroll = null;
  rafs = [];
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("70213: search-island scroll travel", () => {
  it("scrolling DOWN 100px past the top lock walks the pill half off (SLIDE 200)", () => {
    const win = stubWindow(100);
    island();
    h.setters = [];
    win.scrollY = 200;
    scroll!();
    rafs.shift()!();
    expect(progressFrom(0)).toEqual([0.5]);
  });

  it("scrolling UP brings it back, and the travel never passes fully off", () => {
    const win = stubWindow(400);
    island();
    h.setters = [];
    win.scrollY = 300;
    scroll!();
    rafs.shift()!();
    expect(progressFrom(1)).toEqual([0.5]);
    h.setters = [];
    win.scrollY = 600;
    scroll!();
    rafs.shift()!();
    expect(progressFrom(0.8)).toEqual([1]);
  });

  // 70374-2 (lane 70394): progress floors at 0, so scrolling up past the lock from a resting pill
  // never makes it negative (a negative translate3d would lift the pill above its rest position).
  it("scrolling UP from rest, below the top lock, keeps the pill at rest", () => {
    const win = stubWindow(400);
    island();
    h.setters = [];
    win.scrollY = 300;
    scroll!();
    rafs.shift()!();
    expect(progressFrom(0)).toEqual([0]);
  });

  it("at exactly the 48px top lock the pill is docked", () => {
    const win = stubWindow(0);
    island();
    h.setters = [];
    win.scrollY = 48;
    scroll!();
    rafs.shift()!();
    expect(progressFrom(0.7)).toEqual([0]);
  });

  it("the hide travel is the pill's height + its bottom offset + 28px of shadow slack", () => {
    stubWindow(0);
    h.refs = [{ getBoundingClientRect: () => ({ height: 48 }) }];
    island();
    expect(h.setters.filter(([i]) => i === 1).map(([, v]) => v)).toEqual([96]);
  });
});

describe("70213: search-island docking", () => {
  it("phone in a search mode (stayDocked), keyboard dismissed: the pill stays at the top with its exit", () => {
    stubWindow(0);
    h.phone = true;
    const { tree, els } = island({ stayDocked: true, query: "abc" });
    expect(rootClass(tree)).toContain("top-2");
    expect(button(els, copy("SH10"))).toBeDefined();
  });

  it("desktop, focused: the pill never moves to the top", () => {
    stubWindow(0);
    h.states = [undefined, undefined, true];
    const { tree, els } = island({ stayDocked: true });
    expect(rootClass(tree)).not.toContain("top-2");
    expect(button(els, copy("SH10"))).toBeUndefined();
  });

  // Lane 71650, finding 71359-3: `phone` follows the 639.98px query as it changes (rotation,
  // window resize), through the store's subscribe: one "change" listener, removed by its cleanup.
  it("the phone store listens for the width query's change and stops on cleanup", () => {
    const win = stubWindow(0);
    const added: [string, string, unknown][] = [];
    const removed: [string, string, unknown][] = [];
    win.matchMedia = ((q: string) => ({
      matches: false,
      addEventListener: (t: string, fn: unknown) => void added.push([q, t, fn]),
      removeEventListener: (t: string, fn: unknown) => void removed.push([q, t, fn]),
    })) as never;
    island();
    const cb = () => {};
    const stop = h.sub!(cb);
    expect(added).toEqual([["(max-width: 639.98px)", "change", cb]]);
    expect(removed).toEqual([]);
    stop();
    expect(removed).toEqual([["(max-width: 639.98px)", "change", cb]]);
  });
});

describe("70213: search-island buttons", () => {
  it("Clear shows only with a query; it empties the text and puts the caret back", () => {
    stubWindow(0);
    expect(button(island({ query: "" }).els, copy("SH9"))).toBeUndefined();
    let focused = 0;
    h.refs = [undefined, { focus: () => void focused++, blur: () => {} }];
    const { els, calls } = island({ query: "abc" });
    (button(els, copy("SH9"))!.props.onClick as () => void)();
    expect(calls.query).toEqual([""]);
    expect(focused).toBe(1);
  });

  it("Leave search clears the query, drops the keyboard and un-docks at once", () => {
    stubWindow(0);
    h.phone = true;
    let blurred = 0;
    h.refs = [undefined, { focus: () => {}, blur: () => void blurred++ }];
    h.states = [undefined, undefined, true];
    const { els, calls } = island({ query: "abc" });
    (button(els, copy("SH10"))!.props.onClick as () => void)();
    expect(calls).toEqual({ query: [""], focus: [false], keyboard: [false] });
    expect(blurred).toBe(1);
  });

  it("blur tells the keyboard driver now and the focus state only after the 180ms grace", () => {
    vi.useFakeTimers();
    stubWindow(0);
    const { els, calls } = island({ query: "abc" });
    const input = els.find((e) => e.type === "input")!;
    (input.props.onBlur as () => void)();
    expect(calls.keyboard).toEqual([false]);
    vi.advanceTimersByTime(179);
    expect(calls.focus).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(calls.focus).toEqual([false]);
  });
});
