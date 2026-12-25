// Lane 70403 (hand mutants over hover-tip.tsx). No test imported HoverTip, so no mutant of it
// failed a test: where the tip opens, that it closes on leave, that a click dismisses it until the
// pointer leaves, and that a pending show-timer dies with the component (wave-2 K1).
//
// The repo has no DOM test environment, so the component is called as a function with React's
// hooks stubbed by the emulator lanes 8577 and 8584 use (state and refs keep their slots across
// renders; effects are collected and their cleanups run on unmount). Real: hover-tip.tsx. Stubbed:
// the wrapper span the ref points at (getBoundingClientRect), react-dom's createPortal (returns a
// marker holding the tooltip) and `document.body`; fake timers.
import type { ReactElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { copy } from "./copy-text";

const h = vi.hoisted(() => ({
  slots: [] as unknown[],
  i: 0,
  effects: [] as { fn: () => void | (() => void); deps?: unknown[] }[],
  cleanups: [] as ((() => void) | void)[],
  mounted: false,
}));

vi.mock("react", async (orig) => {
  const real = await orig<typeof import("react")>();
  return {
    ...real,
    useState: (v: unknown) => {
      const k = h.i++;
      if (!(k in h.slots)) h.slots[k] = v;
      return [h.slots[k], (n: unknown) => void (h.slots[k] = n)];
    },
    useRef: (v: unknown) => {
      const k = h.i++;
      if (!(k in h.slots)) h.slots[k] = { current: v };
      return h.slots[k];
    },
    useEffect: (fn: () => void | (() => void), deps?: unknown[]) => {
      h.effects.push({ fn, deps });
    },
  };
});
vi.mock("react-dom", async (orig) => {
  const real = await orig<typeof import("react-dom")>();
  return { ...real, createPortal: (node: unknown, to: unknown) => ({ type: "portal", props: { children: node, to } }) };
});
vi.stubGlobal("document", { body: { tag: "body" } });

const { HoverTip } = await import("@/components/hover-tip");

type El = ReactElement<Record<string, unknown>>;
type Props = { label: string; children: string; delay?: number; placement?: "top" | "bottom" };

/** The wrapper's box: left 100, width 40, top 200, bottom 230 (center x 120). */
const BOX = { left: 100, width: 40, top: 200, bottom: 230 };

function render(props: Props): El {
  h.i = 0;
  h.effects = [];
  const out = HoverTip(props) as El;
  if (!h.mounted) {
    h.mounted = true;
    h.cleanups = h.effects.map((e) => e.fn());
    // the wrapper span is in the DOM now: the ref (first hook) points at it
    (h.slots[0] as { current: unknown }).current = { getBoundingClientRect: () => BOX };
  }
  return out;
}
function unmount() {
  h.cleanups.forEach((c) => c?.());
  h.cleanups = [];
}
function reset() {
  h.slots = [];
  h.mounted = false;
  h.cleanups = [];
}
/** The open tooltip (role=tooltip inside the portal), or null. */
function tipOf(el: El): El | null {
  const kids = el.props.children as unknown[];
  const portal = kids.find((k) => k && typeof k === "object" && (k as El).type === "portal") as El | undefined;
  return portal ? (portal.props.children as El) : null;
}
const fire = (el: El, name: "onMouseEnter" | "onMouseLeave" | "onPointerDown") => (el.props[name] as () => void)();

afterEach(() => {
  unmount();
  vi.useRealTimers();
});

describe("70403: HoverTip opens, closes and is dismissed on click", () => {
  it("hover opens the tip centered above the wrapper (placement top)", () => {
    vi.useFakeTimers();
    reset();
    const p: Props = { label: copy("PD15"), children: "btn", placement: "top" };
    const el = render(p);
    expect(tipOf(el)).toBeNull();
    fire(el, "onMouseEnter");
    vi.advanceTimersByTime(0);
    const tip = tipOf(render(p));
    expect(tip, "the tip is open after the 0 ms delay").not.toBeNull();
    expect(tip!.props.role).toBe("tooltip");
    expect(tip!.props.children).toBe(copy("PD15"));
    expect(tip!.props.style).toEqual({ left: 120, top: 192 }); // center x, 8 px above the top
    expect(String(tip!.props.className)).toContain("-translate-y-full");
  });

  it("placement bottom opens it 8 px below the wrapper, not lifted by its own height", () => {
    vi.useFakeTimers();
    reset();
    const p: Props = { label: "Info", children: "btn", placement: "bottom" };
    fire(render(p), "onMouseEnter");
    vi.advanceTimersByTime(0);
    const tip = tipOf(render(p));
    expect(tip!.props.style).toEqual({ left: 120, top: 238 });
    expect(String(tip!.props.className)).not.toContain("-translate-y-full");
  });

  it("a delay holds the tip back until it has passed", () => {
    vi.useFakeTimers();
    reset();
    const p: Props = { label: "Info", children: "btn", delay: 400 };
    fire(render(p), "onMouseEnter");
    vi.advanceTimersByTime(399);
    expect(tipOf(render(p)), "not yet at 399 ms").toBeNull();
    vi.advanceTimersByTime(1);
    expect(tipOf(render(p)), "open at 400 ms").not.toBeNull();
  });

  it("leaving closes an open tip", () => {
    vi.useFakeTimers();
    reset();
    const p: Props = { label: copy("PD15"), children: "btn" };
    fire(render(p), "onMouseEnter");
    vi.advanceTimersByTime(0);
    const el = render(p);
    expect(tipOf(el)).not.toBeNull();
    fire(el, "onMouseLeave");
    expect(tipOf(render(p))).toBeNull();
  });

  it("enter then leave before the show-timer fires: no tip appears afterwards", () => {
    vi.useFakeTimers();
    reset();
    const p: Props = { label: copy("PD15"), children: "btn" };
    const el = render(p);
    fire(el, "onMouseEnter");
    fire(el, "onMouseLeave"); // same tick, the 0 ms timer has not run
    vi.advanceTimersByTime(1000);
    expect(tipOf(render(p))).toBeNull();
  });

  it("a click closes the tip, and a mouseenter before the pointer leaves (a tap's) does not reopen it", () => {
    vi.useFakeTimers();
    reset();
    const p: Props = { label: copy("PD15"), children: "btn" };
    fire(render(p), "onMouseEnter");
    vi.advanceTimersByTime(0);
    let el = render(p);
    expect(tipOf(el)).not.toBeNull();
    fire(el, "onPointerDown");
    el = render(p);
    expect(tipOf(el), "the click dismisses it").toBeNull();
    fire(el, "onMouseEnter"); // touch: pointerdown, then the compatibility mouseenter
    vi.advanceTimersByTime(1000);
    expect(tipOf(render(p)), "suppressed until the pointer leaves").toBeNull();
  });

  it("after a click, leaving re-arms it: the next hover opens the tip again", () => {
    vi.useFakeTimers();
    reset();
    const p: Props = { label: copy("PD14"), children: "btn" };
    let el = render(p);
    fire(el, "onPointerDown");
    fire(render(p), "onMouseLeave");
    fire(render(p), "onMouseEnter");
    vi.advanceTimersByTime(0);
    el = render(p);
    expect(tipOf(el)).not.toBeNull();
    // and a later leave still closes it
    fire(el, "onMouseLeave");
    fire(render(p), "onMouseEnter");
    vi.advanceTimersByTime(0);
    expect(tipOf(render(p)), "every hover after a leave opens it").not.toBeNull();
  });

  it("unmount clears a pending show-timer (wave-2 K1)", () => {
    vi.useFakeTimers();
    reset();
    const p: Props = { label: "Info", children: "btn", delay: 400 };
    fire(render(p), "onMouseEnter");
    expect(vi.getTimerCount()).toBe(1);
    unmount();
    expect(vi.getTimerCount(), "no timer survives the component").toBe(0);
  });
});
