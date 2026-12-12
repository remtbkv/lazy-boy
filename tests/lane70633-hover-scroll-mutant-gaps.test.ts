// Lane 70633, hand-mutant pass over src/components/hover-scroll.tsx. No test reached HoverScroll's
// own rules: the now-playing chip tests render it with a no-op useState, so the shift never moves.
// Each case below is green at main and red on a one-line mutant that passed every related test:
// H1 the overflow measured backwards, H2/H3 the 2 px dead zone, H4/H5 the duration's floor and pace,
// H6 the reset on leave, H8 the slide's direction, H9 the clip on the outer span.
// The return pace (finding 7416-2, Rem's call) is deliberately not pinned.
//
// The repo has no DOM test environment, so the component is called as a function with React's hooks
// stubbed as in tests/lane8571-album-thumb-failed-image.test.ts: useState and useRef keep their slot
// across calls. The refs are pointed at stand-ins carrying scrollWidth and clientWidth.
import { beforeEach, describe, expect, it, vi } from "vitest";

const hooks = vi.hoisted(() => ({ slots: [] as unknown[], i: 0 }));
vi.mock("react", async (orig) => {
  const real = await orig<typeof import("react")>();
  return {
    ...real,
    useState: (init: unknown) => {
      const k = hooks.i++;
      if (!(k in hooks.slots)) hooks.slots[k] = typeof init === "function" ? (init as () => unknown)() : init;
      const set = (v: unknown) => {
        hooks.slots[k] = typeof v === "function" ? (v as (p: unknown) => unknown)(hooks.slots[k]) : v;
      };
      return [hooks.slots[k], set];
    },
    useRef: (init: unknown) => {
      const k = hooks.i++;
      if (!(k in hooks.slots)) hooks.slots[k] = { current: init };
      return hooks.slots[k];
    },
  };
});

import { HoverScroll } from "@/components/hover-scroll";

type El = { props: Record<string, unknown> & { children?: unknown } };
const render = (className?: string) => {
  hooks.i = 0;
  return HoverScroll({ children: "A long song title", className }) as unknown as El;
};
const inner = (outer: El) => outer.props.children as El;
const style = (outer: El) => inner(outer).props.style as { transform: string; transition: string };
const seconds = (outer: El) => Number(/^transform ([\d.]+)s linear$/.exec(style(outer).transition)?.[1]);

/** Mount with text `textPx` wide in a box `boxPx` wide, hover it, and render again. */
function hover(textPx: number, boxPx: number): El {
  hooks.slots = [];
  const outer = render();
  (outer.props.ref as { current: unknown }).current = { clientWidth: boxPx };
  (inner(outer).props.ref as { current: unknown }).current = { scrollWidth: textPx };
  (outer.props.onMouseEnter as () => void)();
  return render();
}

beforeEach(() => {
  hooks.slots = [];
  hooks.i = 0;
});

describe("HoverScroll: the shift, its duration and the reset (lane 70633)", () => {
  it("a 400 px title in a 100 px box slides 300 px left, its end meeting the box's right edge, at ~35 px/s", () => {
    const el = hover(400, 100);
    expect(style(el).transform).toBe("translateX(-300px)");
    expect(seconds(el)).toBeCloseTo(300 / 35, 6);
  });

  it("text that fits, or overflows by 2 px or less, stays put; 3 px over slides 3 px", () => {
    expect(style(hover(80, 100)).transform).toBe("translateX(-0px)");
    expect(style(hover(100, 100)).transform).toBe("translateX(-0px)");
    expect(style(hover(102, 100)).transform).toBe("translateX(-0px)");
    expect(style(hover(103, 100)).transform).toBe("translateX(-3px)");
  });

  // The duration at shift 0 (at rest, and the return after a leave) is finding 7416-2's subject, Rem's
  // call, so only a slide out is timed here.
  it("a short slide takes the 0.5 s floor", () => {
    expect(seconds(hover(103, 100))).toBe(0.5);
  });

  it("leaving puts the text back at the start (where it ends, not how fast)", () => {
    const el = hover(400, 100);
    expect(style(el).transform).toBe("translateX(-300px)");
    (el.props.onMouseLeave as () => void)();
    expect(style(render()).transform).toBe("translateX(-0px)");
  });

  it("the outer span clips the line (overflow-hidden, nowrap) and keeps the caller's className", () => {
    const cls = String(render("text-xs").props.className).split(/\s+/);
    expect(cls).toContain("overflow-hidden");
    expect(cls).toContain("whitespace-nowrap");
    expect(cls).toContain("text-xs");
  });
});
