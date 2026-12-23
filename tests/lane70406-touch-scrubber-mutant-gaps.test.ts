// Lane 70406, a hand-mutant pass over src/components/touch-scrubber.tsx (findings 70406-1 to
// 70406-4). Each case passes at local main and fails on the one-line mutant it names (the
// mutant ids are REPORT.md's table).
//
// The repo has no DOM test environment, so the component is called as a function with React's
// hooks stubbed (lane 8335's harness). Real: touch-scrubber.tsx's effect, `update`, `poke`,
// down/move/up and the markup it returns. Stubbed: the thumb and live state slots (recorded), the
// scroller and track elements, the two observers (recorded, never fired here) and the timers
// (vitest's fake timers).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type Thumb = { left: number; width: number } | null;

const state = vi.hoisted(() => ({
  refs: [] as { current: unknown }[],
  effects: [] as (() => void | (() => void))[],
  thumb: null as { left: number; width: number } | null,
  thumbs: [] as ({ left: number; width: number } | null)[],
  live: false,
  lives: [] as boolean[],
}));

vi.mock("react", async (orig) => {
  const real = await orig<typeof import("react")>();
  return {
    ...real,
    useEffect: (fn: () => void | (() => void)) => {
      state.effects.push(fn);
    },
    useRef: (v: unknown) => {
      const r = { current: v };
      state.refs.push(r);
      return r;
    },
    // The thumb slot starts at null, the live slot at false; both record what is set.
    useState: (v: unknown) =>
      v === null
        ? [state.thumb, (n: Thumb) => void state.thumbs.push(n)]
        : [state.live, (n: boolean) => void state.lives.push(n)],
  };
});

const observers: { kind: string; targets: object[]; disconnected: boolean }[] = [];
for (const kind of ["ResizeObserver", "MutationObserver"]) {
  vi.stubGlobal(
    kind,
    class {
      o = { kind, targets: [] as object[], disconnected: false };
      constructor() {
        observers.push(this.o);
      }
      observe(t: object) {
        this.o.targets.push(t);
      }
      disconnect() {
        this.o.disconnected = true;
      }
      takeRecords() {
        return [];
      }
    },
  );
}

const { TouchScrubber } = await import("@/components/touch-scrubber");

type Handlers = {
  onPointerDown: (e: unknown) => void;
  onPointerMove: (e: unknown) => void;
  onPointerUp: (e: unknown) => void;
  onPointerCancel: (e: unknown) => void;
};
type Tree = {
  props: Handlers & {
    className: string;
    children: { props: { className: string; style: { left: string; width: string } } };
  };
} | null;

function scroller(scrollWidth: number, clientWidth: number, scrollLeft = 0) {
  const listeners: [string, unknown][] = [];
  const removed: [string, unknown][] = [];
  return {
    scrollWidth,
    clientWidth,
    scrollLeft,
    listeners,
    removed,
    addEventListener: (t: string, fn: unknown) => void listeners.push([t, fn]),
    removeEventListener: (t: string, fn: unknown) => void removed.push([t, fn]),
  };
}
type El = ReturnType<typeof scroller>;

let cleanups: (() => void)[] = [];
let capture: ReturnType<typeof vi.fn>;

/** One render, its effects run, the track ref filled (a 200 px track at `left`). */
function mount(el: El, thumb: Thumb, left = 0, width = 200) {
  state.thumb = thumb;
  const tree = TouchScrubber({ scrollerRef: { current: el as unknown as HTMLDivElement } }) as unknown as Tree;
  capture = vi.fn();
  // First useRef in the component is trackRef.
  state.refs[0].current = {
    getBoundingClientRect: () => ({ left, width }),
    setPointerCapture: capture,
  };
  for (const fn of state.effects) {
    const c = fn();
    if (c) cleanups.push(c);
  }
  return tree;
}

const ev = (pointerId: number, clientX: number, preventDefault = () => {}) => ({
  pointerId,
  clientX,
  preventDefault,
});
const scrollOf = (el: El) => el.listeners.find(([t]) => t === "scroll")?.[1] as (() => void) | undefined;

beforeEach(() => {
  state.refs = [];
  state.effects = [];
  state.thumbs = [];
  state.thumb = null;
  state.live = false;
  state.lives = [];
  observers.length = 0;
  cleanups = [];
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

// 70406-1: the thumb's geometry. A 200 px track; content 4x the box gives over = 600 and a 25%
// thumb (50 px), so usable = 150 px.
describe("70406-1 the thumb's size and place", () => {
  it("renders no thumb for a 1 px overflow and a thumb for 2 px (M01)", () => {
    mount(scroller(301, 300), null);
    expect(state.thumbs.at(-1)).toBeNull();
    mount(scroller(302, 300), null);
    expect(state.thumbs.at(-1)).not.toBeNull();
  });

  it("floors the thumb at 16% of the track on a long strip (M03)", () => {
    mount(scroller(2000, 200), null); // 10% by proportion
    expect(state.thumbs.at(-1)).toEqual({ left: 0, width: 16 });
  });

  it("puts the thumb at the scroll's share of the track minus the thumb (M07)", () => {
    mount(scroller(800, 200, 300), null); // halfway: (300 / 600) * 75
    expect(state.thumbs.at(-1)).toEqual({ left: 37.5, width: 25 });
  });

  it("keeps the thumb inside the track under rubber-band overscroll past the end (M05)", () => {
    mount(scroller(800, 200, 700), null);
    expect(state.thumbs.at(-1)).toEqual({ left: 75, width: 25 });
  });

  it("keeps the thumb inside the track under rubber-band overscroll before the start (M06)", () => {
    mount(scroller(800, 200, -50), null);
    expect(state.thumbs.at(-1)).toEqual({ left: 0, width: 25 });
  });

  it("follows the strip's scroll and lights the ink (M08)", () => {
    const el = scroller(800, 200);
    mount(el, null);
    el.scrollLeft = 600;
    scrollOf(el)?.();
    expect(state.thumbs.at(-1)).toEqual({ left: 75, width: 25 });
    expect(state.lives.at(-1)).toBe(true);
  });
});

describe("70406-2 pressing the track", () => {
  it("a press on the thumb of a track that is not at the screen's left edge drags without a jump (M18, M25)", () => {
    // The track starts at 20 px; the thumb covers client x 20..70.
    const el = scroller(800, 200);
    const h = mount(el, { left: 0, width: 25 }, 20)!.props;
    h.onPointerDown(ev(1, 60));
    expect(el.scrollLeft).toBe(0);
    h.onPointerMove(ev(1, 90)); // 30 px of travel: 30 * 4
    expect(el.scrollLeft).toBe(120);
  });

  it("a press on the thumb's left or right edge grabs it, no jump (M20)", () => {
    // scrollLeft 300: the thumb sits at 37.5% = 75 px and is 50 px wide.
    for (const x of [75, 125]) {
      const el = scroller(800, 200, 300);
      const h = mount(el, { left: 37.5, width: 25 })!.props;
      h.onPointerDown(ev(1, x));
      expect(el.scrollLeft).toBe(300);
    }
  });

  it("a press inside the thumb grabs it, no jump (M21)", () => {
    const el = scroller(800, 200, 300);
    const h = mount(el, { left: 37.5, width: 25 })!.props;
    h.onPointerDown(ev(1, 110));
    expect(el.scrollLeft).toBe(300);
  });

  it("a tap on the track centres the thumb under the finger (M22, M24)", () => {
    const el = scroller(800, 200);
    const h = mount(el, { left: 0, width: 25 })!.props;
    h.onPointerDown(ev(1, 100)); // (100 - 25) / 150 of 600
    expect(el.scrollLeft).toBe(300);
  });

  it("a tap at the track's far end scrolls to the end and drags back from there (M23)", () => {
    const el = scroller(800, 200);
    const h = mount(el, { left: 0, width: 25 })!.props;
    h.onPointerDown(ev(1, 195));
    expect(el.scrollLeft).toBe(600);
    h.onPointerMove(ev(1, 185)); // 10 px left: 600 - 40
    expect(el.scrollLeft).toBe(560);
  });

  it("a press mid rubber-band anchors the drag at the strip's real start (M19)", () => {
    const el = scroller(800, 200, -40);
    const h = mount(el, { left: 0, width: 25 })!.props;
    h.onPointerDown(ev(1, 10));
    expect(el.scrollLeft).toBe(0);
    h.onPointerMove(ev(1, 20));
    expect(el.scrollLeft).toBe(40);
  });

  it("a tap at the track's near start scrolls to the start and drags right from there (70455 O1)", () => {
    const el = scroller(800, 200, 600);
    const h = mount(el, { left: 75, width: 25 })!.props;
    h.onPointerDown(ev(1, 5));
    expect(el.scrollLeft).toBe(0);
    h.onPointerMove(ev(1, 15)); // 10 px right: 0 + 40
    expect(el.scrollLeft).toBe(40);
  });

  it("a press mid rubber-band past the end anchors the drag at the strip's real end (70455 O2)", () => {
    const el = scroller(800, 200, 640);
    const h = mount(el, { left: 75, width: 25 })!.props;
    h.onPointerDown(ev(1, 190));
    expect(el.scrollLeft).toBe(600);
    h.onPointerMove(ev(1, 180)); // 10 px left: 600 - 40
    expect(el.scrollLeft).toBe(560);
  });

  it("captures the pointer and stops the default on the press (M16, M17)", () => {
    const el = scroller(800, 200);
    const h = mount(el, { left: 0, width: 25 })!.props;
    const pd = vi.fn();
    h.onPointerDown(ev(7, 10, pd));
    expect(capture).toHaveBeenCalledWith(7);
    expect(pd).toHaveBeenCalled();
  });
});

describe("70406-3 dragging past the ends", () => {
  it("a drag past the right end stops at the strip's end (M28)", () => {
    const el = scroller(800, 200);
    const h = mount(el, { left: 0, width: 25 })!.props;
    h.onPointerDown(ev(1, 10));
    h.onPointerMove(ev(1, 300));
    expect(el.scrollLeft).toBe(600);
  });

  it("a drag past the left end stops at the strip's start (M29)", () => {
    const el = scroller(800, 200);
    const h = mount(el, { left: 0, width: 25 })!.props;
    h.onPointerDown(ev(1, 10));
    h.onPointerMove(ev(1, -100));
    expect(el.scrollLeft).toBe(0);
  });

  it("a move over a track with no width leaves the strip where it is (M27)", () => {
    const el = scroller(800, 200, 300);
    const h = mount(el, { left: 37.5, width: 25 }, 0, 200)!.props;
    h.onPointerDown(ev(1, 100));
    // The track lays out to no width mid-drag (display:none from sm up).
    (state.refs[0].current as { getBoundingClientRect: () => object }).getBoundingClientRect = () => ({
      left: 0,
      width: 0,
    });
    h.onPointerMove(ev(1, 100));
    expect(el.scrollLeft).toBe(300);
  });
});

describe("70406-4 the ink's fade, the markup and the cleanup", () => {
  it("the ink stays lit while a still finger holds the thumb (M34)", () => {
    const h = mount(scroller(800, 200), { left: 0, width: 25 })!.props;
    h.onPointerDown(ev(1, 10));
    vi.advanceTimersByTime(2000);
    expect(state.lives).toEqual([true]);
  });

  it("the ink fades 0.7 s after the finger lifts, held past the scroll's timer (M32, M35)", () => {
    const h = mount(scroller(800, 200), { left: 0, width: 25 })!.props;
    h.onPointerDown(ev(1, 10));
    vi.advanceTimersByTime(2000); // the finger rests: the down's timer passes with the drag held
    h.onPointerUp(ev(1, 10));
    vi.advanceTimersByTime(699);
    expect(state.lives.at(-1)).toBe(true);
    vi.advanceTimersByTime(1);
    expect(state.lives.at(-1)).toBe(false);
  });

  it("the track is hidden from sm up and the thumb is placed by left and width (M36, M38)", () => {
    const tree = mount(scroller(800, 200, 300), { left: 37.5, width: 25 })!;
    expect(tree.props.className.split(" ")).toContain("sm:hidden");
    expect(tree.props.children.props.style).toEqual({ left: "37.5%", width: "25%" });
  });

  it("the thumb's ink is bright while live and faint at rest (M37)", () => {
    state.live = true;
    let tree = mount(scroller(800, 200), { left: 0, width: 25 })!;
    expect(tree.props.children.props.className).toContain("bg-white/35");
    state.live = false;
    tree = mount(scroller(800, 200), { left: 0, width: 25 })!;
    expect(tree.props.children.props.className).toContain("bg-white/[0.09]");
  });

  it("unmount removes the scroll listener it added (M11)", () => {
    const el = scroller(800, 200);
    mount(el, null);
    for (const c of cleanups) c();
    expect(el.removed).toEqual([["scroll", scrollOf(el)]]);
  });

  it("unmount disconnects both observers (M12, M13)", () => {
    mount(scroller(800, 200), null);
    for (const c of cleanups) c();
    expect(observers.map((o) => [o.kind, o.disconnected])).toEqual([
      ["ResizeObserver", true],
      ["MutationObserver", true],
    ]);
  });

  it("unmount clears a pending fade (M14)", () => {
    const el = scroller(800, 200);
    mount(el, null);
    scrollOf(el)?.(); // poke: lit, fade pending
    for (const c of cleanups) c();
    vi.advanceTimersByTime(2000);
    expect(state.lives).toEqual([true]);
  });
});
