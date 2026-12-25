// Lane 71651, findings 71379-2 and 71379-3 (lane 71379's seeded mutant sample of sort-menu.tsx).
// Six mutants survived the full suite. 71379-2: scheduleClose's openTimer clear negated (:72), so a
// sweep past the trigger opens the menu at 220 ms; OPEN_DELAY as 0 (:49), a flash on every pass;
// onOpenChange(true)'s openTimer clear negated (:127), so the hover timer fires after a click-open
// and a quick close lands in a fake grace; the pick branch's `openedByHover.current = false` dropped
// (:140), so a click-reopen inherits the old hover grace. 71379-3: the click guard's capture flag as
// false in addEventListener (:106) or removeEventListener (:110). Each case names its mutant.
//
// Harness as in lane70234-sort-menu.test.ts: the component is called as a function with React's
// hooks stubbed (the repo has no DOM test environment). useState records each setter call as
// [index, value]; useRef records each ref in call order; useEffect records its callback here so the
// listener case can run it against a stubbed `document`. Timers and Date.now are vitest's fakes.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  si: 0,
  sets: [] as [number, unknown][],
  refs: [] as { current: unknown }[],
  effects: [] as (() => void | (() => void))[],
}));

vi.mock("react", async (orig) => {
  const real = await orig<typeof import("react")>();
  return {
    ...real,
    useEffect: (fn: () => void | (() => void)) => void state.effects.push(fn),
    useLayoutEffect: () => {},
    useRef: (v: unknown) => {
      const r = { current: v };
      state.refs.push(r);
      return r;
    },
    useState: (v: unknown) => {
      const i = state.si++;
      return [v, (n: unknown) => void state.sets.push([i, n])];
    },
  };
});

const { SortMenu } = await import("@/components/sort-menu");

type El = { type?: unknown; key?: unknown; props?: Record<string, unknown> & { children?: unknown } };
function findAll(node: unknown, pred: (e: El) => boolean, out: El[] = []): El[] {
  if (!node || typeof node !== "object") return out;
  if (Array.isArray(node)) {
    for (const n of node) findAll(n, pred, out);
    return out;
  }
  const el = node as El;
  if (el.props && pred(el)) out.push(el);
  findAll(el.props?.children, pred, out);
  return out;
}
const find = (node: unknown, pred: (e: El) => boolean) => findAll(node, pred)[0] ?? null;

// SortMenu's useRef order: openTimer 0, closeTimer 1, openedAt 2, openedByHover 3, selecting 4,
// triggerWrap 5, openRef 6. useState: open 0.
const OPENED_AT = 2;
const BY_HOVER = 3;
const OPTS = [
  { key: "name", label: "Name" },
  { key: "date", label: "Date" },
] as const;

function sortMenu() {
  state.si = 0;
  state.sets = [];
  state.refs = [];
  state.effects = [];
  return SortMenu<"name" | "date">({ value: "date", options: OPTS, onSelect: () => {} });
}
const items = (el: unknown) => findAll(el, (e) => e.key === "name" || e.key === "date");
const trigger = (el: unknown) =>
  find(el, (e) => "render" in e.props! && typeof e.props!.onMouseEnter === "function")!;
const enter = (el: unknown) => (trigger(el).props!.onMouseEnter as () => void)();
const leave = (el: unknown) => (trigger(el).props!.onMouseLeave as () => void)();
const onOpenChange = (el: unknown) =>
  find(el, (e) => typeof e.props?.onOpenChange === "function")!.props!.onOpenChange as (o: boolean) => void;
const openCalls = () => state.sets.filter(([i]) => i === 0).map(([, v]) => v);

let hover: boolean;
beforeEach(() => {
  hover = true;
  vi.stubGlobal("window", { matchMedia: () => ({ matches: hover }) });
  vi.useFakeTimers();
  vi.setSystemTime(1_000_000);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("sort-menu.tsx hover timers (finding 71379-2)", () => {
  it("scheduleClose's openTimer clear (:72): enter at 0 ms, leave at 50 ms keeps the menu shut at 220 ms and after", () => {
    const el = sortMenu();
    enter(el);
    vi.advanceTimersByTime(50);
    leave(el);
    vi.advanceTimersByTime(170); // t = 220 ms, OPEN_DELAY
    expect(openCalls()).not.toContain(true);
    vi.advanceTimersByTime(1000);
    expect(openCalls()).toEqual([false]);
    expect(state.refs[BY_HOVER].current).toBe(false);
  });

  it("OPEN_DELAY (:49): a hover does not open the menu before 220 ms, and opens it at 220 ms", () => {
    const el = sortMenu();
    enter(el);
    vi.advanceTimersByTime(219);
    expect(openCalls()).toEqual([]);
    expect(state.refs[BY_HOVER].current).toBe(false);
    vi.advanceTimersByTime(1);
    expect(openCalls()).toEqual([true]);
    expect(state.refs[BY_HOVER].current).toBe(true);
    expect(state.refs[OPENED_AT].current).toBe(1_000_220);
  });

  it("lane 72784 (review 72782, 3): without a mouse the mouseenter a tap sends opens nothing; the press does", () => {
    hover = false;
    const el = sortMenu();
    enter(el);
    vi.advanceTimersByTime(1000);
    expect(openCalls()).toEqual([]);
    onOpenChange(el)(true);
    expect(openCalls()).toEqual([true]);
  });

  it("onOpenChange(true)'s openTimer clear (:127): a click-open 100 ms into a hover cancels the hover timer, so a quick close closes", () => {
    const el = sortMenu();
    enter(el);
    vi.advanceTimersByTime(100);
    onOpenChange(el)(true); // the click-open
    vi.advanceTimersByTime(200); // t = 300 ms, past the hover timer's 220 ms
    expect(openCalls()).toEqual([true]);
    expect(state.refs[BY_HOVER].current).toBe(false);
    onOpenChange(el)(false); // the quick close, 200 ms after the click-open
    expect(openCalls()).toEqual([true, false]);
  });

  it("the pick's grace reset (:140): after a pick from a hover-opened menu, a click-reopen closes on a quick press", () => {
    const el = sortMenu();
    enter(el);
    vi.advanceTimersByTime(220); // hover-open
    expect(openCalls()).toEqual([true]);
    (items(el)[0].props!.onClick as () => void)(); // the pick
    onOpenChange(el)(false);
    expect(openCalls()).toEqual([true, false]);
    vi.advanceTimersByTime(50);
    onOpenChange(el)(true); // click-reopen, 50 ms after the hover-open
    vi.advanceTimersByTime(50);
    onOpenChange(el)(false); // close, 100 ms after the hover-open: inside that open's 450 ms grace
    expect(openCalls()).toEqual([true, false, true, false]);
    expect(state.refs[BY_HOVER].current).toBe(false);
  });
});

describe("sort-menu.tsx click-grace capture listeners (finding 71379-3)", () => {
  it("mounting adds the three guard listeners with capture true (:104-106); unmounting removes the same three (:108-110)", () => {
    const add = vi.fn();
    const remove = vi.fn();
    vi.stubGlobal("document", { addEventListener: add, removeEventListener: remove });
    sortMenu();
    const cleanups = state.effects.map((fn) => fn()).filter((c): c is () => void => typeof c === "function");
    expect(add.mock.calls.map(([type, , capture]) => [type, capture])).toEqual([
      ["pointerdown", true],
      ["mousedown", true],
      ["click", true],
    ]);
    const swallow = add.mock.calls[0][1];
    expect(typeof swallow).toBe("function");
    expect(add.mock.calls.every(([, fn]) => fn === swallow)).toBe(true);
    expect(remove).not.toHaveBeenCalled();
    for (const c of cleanups) c();
    expect(remove.mock.calls).toEqual(add.mock.calls);
  });
});
