// Lane 8578, finding 7919-4 (from lane 7919's audit of the Home components), cases copied from
// that audit's test.
//
// The thin scrollbar stayed lit after the pointer left the browser window from inside a scroll
// area. ScrollbarHover listened to `mouseover` alone and hid the bar when a mouseover landed
// outside every `.thin-scroll`. Leaving the window fires `mouseout` with no relatedTarget and no
// `mouseover`, so the bar stayed shown until the pointer came back, and a reveal still pending
// (the 120 ms SHOW_DELAY) fired after the pointer had gone. A `mouseout` with a null relatedTarget
// now cancels the pending reveal and schedules the same 320 ms hide; a `mouseout` to another
// element in the page is left to the `mouseover` that follows it.
//
// The repo has no DOM test environment, so the component's effect is called with React's useEffect
// stubbed (as lanes 7919, 7942 and 8335 did). Real: scrollbar-hover.tsx. Stubbed: `document` (a
// plain EventTarget) and elements with `closest` and `classList`; fake timers.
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
function over(target: object) {
  const e = new Event("mouseover");
  Object.defineProperty(e, "target", { value: target });
  doc.dispatchEvent(e);
}
/** A mouseout from `from` to `to`; `to` null is the pointer leaving the browser window. */
function out(from: object, to: object | null) {
  const e = new Event("mouseout");
  Object.defineProperty(e, "target", { value: from });
  Object.defineProperty(e, "relatedTarget", { value: to });
  doc.dispatchEvent(e);
}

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

describe("7919-4: leaving the window from inside a scroll area", () => {
  it("a shown bar hides 320 ms after the pointer leaves the window", () => {
    vi.useFakeTimers();
    mount();
    const tray = el(true);
    over(tray);
    vi.advanceTimersByTime(200);
    expect(tray.classList.contains("thin-scroll-active")).toBe(true);
    out(tray, null);
    vi.advanceTimersByTime(319);
    expect(tray.classList.contains("thin-scroll-active")).toBe(true); // lingers, as on a leave inside the page
    vi.advanceTimersByTime(1);
    expect(tray.classList.contains("thin-scroll-active")).toBe(false);
  });

  it("a reveal still pending when the pointer leaves the window never lights the bar", () => {
    vi.useFakeTimers();
    mount();
    const tray = el(true);
    over(tray);
    vi.advanceTimersByTime(50); // inside SHOW_DELAY
    out(tray, null);
    vi.advanceTimersByTime(1000);
    expect(tray.classList.contains("thin-scroll-active")).toBe(false);
  });

  it("control: a mouseout to another element inside the page does not hide the bar", () => {
    vi.useFakeTimers();
    mount();
    const tray = el(true);
    over(tray);
    vi.advanceTimersByTime(200);
    out(tray, el(false)); // no mouseover follows here: only the mouseover path may hide it
    vi.advanceTimersByTime(1000);
    expect(tray.classList.contains("thin-scroll-active")).toBe(true);
  });

  it("control: moving onto a non-scroll element hides the bar", () => {
    vi.useFakeTimers();
    mount();
    const tray = el(true);
    over(tray);
    vi.advanceTimersByTime(200);
    over(el(false));
    vi.advanceTimersByTime(1000);
    expect(tray.classList.contains("thin-scroll-active")).toBe(false);
  });
});
