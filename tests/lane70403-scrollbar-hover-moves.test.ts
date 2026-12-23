// Lane 70403 (hand mutants over scrollbar-hover.tsx). Lane 8578's test holds the window-leave
// path; these cases hold the moves inside the page the file's comments describe: the reveal waits
// SHOW_DELAY (120 ms) so a sweep across an area does not flash its bar, re-entering an area inside
// the HIDE_DELAY linger keeps its bar, and only the area under the pointer is lit.
//
// The repo has no DOM test environment, so the component's effect is called with React's useEffect
// stubbed, as lane 8578's test does. Real: scrollbar-hover.tsx. Stubbed: `document` (a plain
// EventTarget) and elements with `closest` and `classList`; fake timers.
import { afterEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ effects: [] as (() => void | (() => void))[] }));
vi.mock("react", async (orig) => {
  const real = await orig<typeof import("react")>();
  return { ...real, useEffect: (fn: () => void | (() => void)) => void state.effects.push(fn) };
});

const doc = new EventTarget();
vi.stubGlobal("document", doc);

const { ScrollbarHover } = await import("@/components/scrollbar-hover");

function el(scrollable: boolean) {
  const classes = new Set<string>(scrollable ? ["thin-scroll"] : []);
  const self = {
    classList: {
      add: (c: string) => void classes.add(c),
      remove: (c: string) => void classes.delete(c),
      contains: (c: string) => classes.has(c),
    },
    closest: (sel: string) => (sel === ".thin-scroll" && classes.has("thin-scroll") ? self : null),
  };
  return self;
}
type Area = ReturnType<typeof el>;
function over(target: object) {
  const e = new Event("mouseover");
  Object.defineProperty(e, "target", { value: target });
  doc.dispatchEvent(e);
}
const lit = (a: Area) => a.classList.contains("thin-scroll-active");

let cleanup: (() => void) | void;
function mount() {
  state.effects = [];
  ScrollbarHover();
  cleanup = state.effects[0]();
}
afterEach(() => {
  cleanup?.();
  cleanup = undefined;
  vi.useRealTimers();
});

describe("70403: the thin scrollbar's show and hide inside the page", () => {
  it("the bar shows after the pointer dwells 120 ms, not before", () => {
    vi.useFakeTimers();
    mount();
    const a = el(true);
    over(a);
    vi.advanceTimersByTime(119);
    expect(lit(a), "a sweep shorter than SHOW_DELAY does not light it").toBe(false);
    vi.advanceTimersByTime(1);
    expect(lit(a)).toBe(true);
  });

  it("leaving onto the page keeps the bar 320 ms, then hides it", () => {
    vi.useFakeTimers();
    mount();
    const a = el(true);
    over(a);
    vi.advanceTimersByTime(200);
    over(el(false));
    vi.advanceTimersByTime(319);
    expect(lit(a)).toBe(true);
    vi.advanceTimersByTime(1);
    expect(lit(a)).toBe(false);
  });

  it("back inside the area before the linger ends: the bar stays", () => {
    vi.useFakeTimers();
    mount();
    const a = el(true);
    over(a);
    vi.advanceTimersByTime(200);
    over(el(false));
    vi.advanceTimersByTime(100);
    over(a); // back within HIDE_DELAY
    vi.advanceTimersByTime(2000);
    expect(lit(a), "the pending hide is cancelled while the pointer is inside").toBe(true);
  });

  it("moving from a shown area to another: only the new one is lit", () => {
    vi.useFakeTimers();
    mount();
    const a = el(true);
    const b = el(true);
    over(a);
    vi.advanceTimersByTime(200);
    over(b);
    vi.advanceTimersByTime(200);
    expect(lit(b)).toBe(true);
    expect(lit(a), "the previous area's bar goes off").toBe(false);
  });

  it("sweeping across one area onto another inside 120 ms: the first never lights", () => {
    vi.useFakeTimers();
    mount();
    const a = el(true);
    const b = el(true);
    over(a);
    vi.advanceTimersByTime(50);
    over(b);
    vi.advanceTimersByTime(80); // a's reveal would have fired at 120
    expect(lit(a)).toBe(false);
    vi.advanceTimersByTime(100);
    expect(lit(a)).toBe(false);
    expect(lit(b)).toBe(true);
  });

  it("shown area, a brush over another, back before its reveal: the other never lights", () => {
    vi.useFakeTimers();
    mount();
    const a = el(true);
    const b = el(true);
    over(a);
    vi.advanceTimersByTime(200);
    over(b);
    vi.advanceTimersByTime(50);
    over(a); // back to the shown area inside b's SHOW_DELAY
    vi.advanceTimersByTime(1000);
    expect(lit(b)).toBe(false);
    expect(lit(a)).toBe(true);
  });
});
