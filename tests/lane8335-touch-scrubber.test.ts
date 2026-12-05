// Lane 8335, findings 7912-1 and 7912-2 (from lane 7912's audit of the touch scrubber), cases
// copied from that audit's tests.
//
// 7912-1: the scrubber's drag was one slot every pointer wrote and read. A second touch on the
// strip re-anchored the first finger's drag (and, as a track tap, jumped the strip), and the
// second finger lifting ended the first finger's drag. The drag now belongs to the pointer that
// started it.
//
// 7912-2: the thumb was re-measured only on scroll and on a resize of the scroller's own box. Home's
// "Show more days" (day-cards.tsx `extend`) adds cards inside a flex-1 scroller, so scrollWidth grows
// and the box does not: the thumb kept its old size and place until the next swipe. The scrubber now
// also re-measures when the scroller's children change.
//
// The repo has no DOM test environment, so the component is called as a function with React's
// hooks stubbed (as lanes 7912, 7942 and 7952 did). Real: touch-scrubber.tsx's effect, `update` and
// down/move/up. Stubbed: the thumb state, the scroller and track elements, and the browser's two
// observers, simulated by their contract (a ResizeObserver calls back for an observed element whose
// box changed; a MutationObserver calls back for a childList change under an element it observes
// with childList).
import { beforeEach, describe, expect, it, vi } from "vitest";

type Thumb = { left: number; width: number } | null;

const state = vi.hoisted(() => ({
  refs: [] as { current: unknown }[],
  effects: [] as (() => void | (() => void))[],
  thumb: null as { left: number; width: number } | null,
  thumbs: [] as ({ left: number; width: number } | null)[],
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
    // The thumb slot (the only useState starting at null) reads what the scroll effect would
    // have set, and records each value the effect sets.
    useState: (v: unknown) =>
      v === null
        ? [state.thumb, (n: Thumb) => void state.thumbs.push(n)]
        : [v, () => {}],
  };
});

type Box = { w: number; h: number };
const resizeObservers: { cb: () => void; targets: Map<object, Box> }[] = [];
const mutationObservers: { cb: () => void; targets: object[] }[] = [];
function boxOf(t: { clientWidth?: number; clientHeight?: number }): Box {
  return { w: t.clientWidth ?? 0, h: t.clientHeight ?? 0 };
}
vi.stubGlobal(
  "ResizeObserver",
  class {
    o: { cb: () => void; targets: Map<object, Box> };
    constructor(cb: () => void) {
      this.o = { cb, targets: new Map() };
      resizeObservers.push(this.o);
    }
    observe(t: object) {
      this.o.targets.set(t, boxOf(t));
    }
    disconnect() {
      this.o.targets.clear();
    }
  },
);
vi.stubGlobal(
  "MutationObserver",
  class {
    o: { cb: () => void; targets: object[] };
    constructor(cb: () => void) {
      this.o = { cb, targets: [] };
      mutationObservers.push(this.o);
    }
    observe(t: object, opts: { childList?: boolean }) {
      if (opts?.childList) this.o.targets.push(t);
    }
    disconnect() {
      this.o.targets = [];
    }
    takeRecords() {
      return [];
    }
  },
);

/** What the browser does after a layout: notify the observers whose condition changed. */
function layout(childrenChangedUnder: object | null) {
  for (const o of resizeObservers) {
    let fire = false;
    for (const [t, was] of o.targets) {
      const now = boxOf(t as { clientWidth?: number; clientHeight?: number });
      if (now.w !== was.w || now.h !== was.h) fire = true;
      o.targets.set(t, now);
    }
    if (fire) o.cb();
  }
  for (const o of mutationObservers) {
    if (childrenChangedUnder && o.targets.includes(childrenChangedUnder)) o.cb();
  }
}

const { TouchScrubber } = await import("@/components/touch-scrubber");

type Handlers = {
  onPointerDown: (e: unknown) => void;
  onPointerMove: (e: unknown) => void;
  onPointerUp: (e: unknown) => void;
  onPointerCancel: (e: unknown) => void;
};

function scroller(scrollWidth: number, clientWidth: number) {
  return {
    scrollWidth,
    clientWidth,
    clientHeight: 120,
    scrollLeft: 0,
    children: [] as object[],
    addEventListener: () => {},
    removeEventListener: () => {},
  };
}

/** One render, its effects run, the track ref filled. */
function mount(el: ReturnType<typeof scroller>, thumb: Thumb) {
  state.thumb = thumb;
  const tree = TouchScrubber({ scrollerRef: { current: el as unknown as HTMLDivElement } }) as unknown as {
    props: Handlers;
  } | null;
  // First useRef in the component is trackRef.
  state.refs[0].current = {
    getBoundingClientRect: () => ({ left: 0, width: 200 }),
    setPointerCapture: () => {},
  };
  for (const fn of state.effects) fn();
  return tree?.props as Handlers;
}

const ev = (pointerId: number, clientX: number) => ({ pointerId, clientX, preventDefault: () => {} });

beforeEach(() => {
  state.refs = [];
  state.effects = [];
  state.thumbs = [];
  state.thumb = null;
  resizeObservers.length = 0;
  mutationObservers.length = 0;
});

describe("7912-1 touch scrubber with two pointers", () => {
  // A 200px track under a strip whose content is 4x its width: over = 600, thumb 25% = 50px,
  // usable = 150px, so 1px of thumb travel = 4px of scroll.
  it("control: one finger on the thumb drags the strip 4px per px and lifting ends the drag", () => {
    const el = scroller(800, 200);
    const h = mount(el, { left: 0, width: 25 });
    h.onPointerDown(ev(1, 10));
    h.onPointerMove(ev(1, 40));
    expect(el.scrollLeft).toBe(120);
    h.onPointerUp(ev(1, 40));
    h.onPointerMove(ev(1, 80));
    expect(el.scrollLeft).toBe(120);
  });

  it("a second touch does not jump the strip or re-anchor the first finger's drag", () => {
    const el = scroller(800, 200);
    const h = mount(el, { left: 0, width: 25 });
    h.onPointerDown(ev(1, 10)); // finger 1 on the thumb
    h.onPointerMove(ev(1, 40)); // 30px -> 120
    expect(el.scrollLeft).toBe(120);
    h.onPointerDown(ev(2, 180)); // finger 2 lands on the far end of the strip
    expect(el.scrollLeft).toBe(120);
    h.onPointerMove(ev(2, 190)); // finger 2's moves are not a drag
    expect(el.scrollLeft).toBe(120);
    h.onPointerMove(ev(1, 45)); // finger 1 moves 5px further right: 120 + 5 * 4
    expect(el.scrollLeft).toBe(140);
  });

  it("the other finger lifting or cancelling does not end the first finger's drag", () => {
    const el = scroller(800, 200);
    const h = mount(el, { left: 0, width: 25 });
    h.onPointerDown(ev(1, 10));
    h.onPointerDown(ev(2, 180));
    h.onPointerUp(ev(2, 180)); // finger 2 lifts
    h.onPointerCancel(ev(3, 100)); // an unrelated pointer is cancelled
    h.onPointerMove(ev(1, 30)); // finger 1 is still down and moves 20px: 20 * 4
    expect(el.scrollLeft).toBe(80);
  });

  it("a drag whose track unmounted (the content came to fit) does not block the next one", () => {
    // Finger 1's up never reaches the track, which unmounts once the content fits. When the
    // content overflows again, a new finger must be able to drag.
    const el = scroller(800, 200);
    const h = mount(el, { left: 0, width: 25 });
    h.onPointerDown(ev(1, 10));
    el.clientWidth = 800; // the box widens to fit the content
    layout(null);
    expect(state.thumbs.at(-1)).toBeNull();
    el.clientWidth = 200;
    layout(null);
    expect(state.thumbs.at(-1)).not.toBeNull();
    h.onPointerDown(ev(4, 10));
    h.onPointerMove(ev(4, 40));
    expect(el.scrollLeft).toBe(120);
  });
});

describe("7912-2 scrubber after the strip's content grows", () => {
  it("control: a resize of the scroller's own box re-measures the thumb", () => {
    const el = scroller(600, 300);
    mount(el, null);
    expect(state.thumbs.at(-1)).toEqual({ left: 0, width: 50 });
    el.clientWidth = 150; // the tray narrows, the content stays
    layout(null);
    expect(state.thumbs.at(-1)).toEqual({ left: 0, width: 25 });
  });

  it("re-sizes the thumb when 'Show more days' widens the content but not the box", () => {
    // Seven day cards in a 300px strip: content 600px, thumb 50%.
    const el = scroller(600, 300);
    mount(el, null);
    expect(state.thumbs.at(-1)).toEqual({ left: 0, width: 50 });
    // extend(): thirty days now, the same 300px box. 300 / 1500 = 20%.
    el.scrollWidth = 1500;
    el.children.push({});
    layout(el);
    expect(state.thumbs.at(-1)).toEqual({ left: 0, width: 20 });
  });

  it("shows the scrubber when the content starts to overflow a strip that used to fit", () => {
    const el = scroller(300, 300);
    mount(el, null);
    expect(state.thumbs.at(-1)).toBeNull();
    el.scrollWidth = 900;
    el.children.push({});
    layout(el);
    expect(state.thumbs.at(-1)).not.toBeNull();
  });

  it("control: a layout with the same content and box sets nothing new", () => {
    const el = scroller(600, 300);
    mount(el, null);
    const n = state.thumbs.length;
    layout(null);
    expect(state.thumbs.length).toBe(n);
  });
});
