// Lane 8361, finding 8337-1 (lane 8337's review of 09cd047, which fixed finding 7912-2), cases
// copied from that review's test.
//
// 09cd047 re-measured the touch scrubber when the scroller's children changed, observing the
// scroller with `{ childList: true }` only. Home's day strip (home/day-cards.tsx) has one child
// whose width changes without being added or removed: the "Show more days" chevron, which gains
// `<span>See all</span>` when the next rung is the all-days rung (PHONE_SPANS = [7, 14, 28,
// 100000], so on reaching level 2). When that press adds no cards (a history with no more days
// than are already shown), the only DOM change is that span, inserted inside the chevron, a
// grandchild of the scroller. A childList observer without `subtree` is not told about it and the
// scroller's box does not change, so the thumb kept its old size and place, or the scrubber stayed
// hidden on a strip that had just started to overflow, until the next swipe. The scrubber now
// observes the scroller's whole subtree.
//
// The repo has no DOM test environment, so the component is called as a function with React's
// hooks stubbed (lane 8335's harness). Real: touch-scrubber.tsx's effect and `update`. Stubbed: the
// thumb state, the scroller and track elements, and the browser's two observers, simulated by their
// contract (a ResizeObserver calls back for an observed element whose box changed; a
// MutationObserver calls back for a childList change under an element it observes with childList,
// or under any descendant of one it observes with childList and subtree).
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

type Node = { parent?: Node | null; clientWidth?: number; clientHeight?: number };
type Box = { w: number; h: number };
const resizeObservers: { cb: () => void; targets: Map<object, Box> }[] = [];
const mutationObservers: { cb: () => void; targets: { t: Node; subtree: boolean }[] }[] = [];
function boxOf(t: Node): Box {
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
    observe(t: Node) {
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
    o: { cb: () => void; targets: { t: Node; subtree: boolean }[] };
    constructor(cb: () => void) {
      this.o = { cb, targets: [] };
      mutationObservers.push(this.o);
    }
    observe(t: Node, opts: { childList?: boolean; subtree?: boolean }) {
      if (opts?.childList) this.o.targets.push({ t, subtree: !!opts.subtree });
    }
    disconnect() {
      this.o.targets = [];
    }
    takeRecords() {
      return [];
    }
  },
);

/** What the browser does after a layout: notify the observers whose condition changed. A child
 *  was added or removed under `childrenChangedUnder`. */
function layout(childrenChangedUnder: Node) {
  for (const o of resizeObservers) {
    let fire = false;
    for (const [t, was] of o.targets) {
      const now = boxOf(t as Node);
      if (now.w !== was.w || now.h !== was.h) fire = true;
      o.targets.set(t, now);
    }
    if (fire) o.cb();
  }
  for (const o of mutationObservers) {
    const hit = o.targets.some(({ t, subtree }) => {
      if (t === childrenChangedUnder) return true;
      if (!subtree) return false;
      for (let n = childrenChangedUnder.parent; n; n = n.parent) if (n === t) return true;
      return false;
    });
    if (hit) o.cb();
  }
}

const { TouchScrubber } = await import("@/components/touch-scrubber");

function scroller(scrollWidth: number, clientWidth: number) {
  return {
    parent: null,
    scrollWidth,
    clientWidth,
    clientHeight: 120,
    scrollLeft: 0,
    addEventListener: () => {},
    removeEventListener: () => {},
  };
}

/** One render, its effects run, the track ref filled. */
function mount(el: ReturnType<typeof scroller>, thumb: Thumb) {
  state.thumb = thumb;
  TouchScrubber({ scrollerRef: { current: el as unknown as HTMLDivElement } });
  // First useRef in the component is trackRef.
  state.refs[0].current = {
    getBoundingClientRect: () => ({ left: 0, width: 200 }),
    setPointerCapture: () => {},
  };
  for (const fn of state.effects) fn();
}

// Phone geometry from day-cards.tsx: cards w-[104px], gap-2 (8 px). The chevron (px-1.5 around
// a size-5 icon) is 32 px; "See all" (text-xs) plus gap-1 adds about 42 px to it.
const CARD = 104, GAP = 8, CHEVRON = 32, SEE_ALL = 42;
const stripWidth = (cards: number, label: boolean) =>
  cards * CARD + cards * GAP + CHEVRON + (label ? SEE_ALL : 0);

beforeEach(() => {
  state.refs = [];
  state.effects = [];
  state.thumbs = [];
  state.thumb = null;
  resizeObservers.length = 0;
  mutationObservers.length = 0;
});

describe("8337-1 the chevron's 'See all' label widens the strip without adding a card", () => {
  it("re-sizes the thumb when only the chevron grows", () => {
    const el = scroller(stripWidth(14, false), 280);
    const chevron: Node = { parent: el as unknown as Node };
    mount(el, { left: 0, width: (280 / stripWidth(14, false)) * 100 });
    const before = state.thumbs.length;
    el.scrollWidth = stripWidth(14, true);
    layout(chevron); // the <span>See all</span> is inserted inside the chevron
    expect(state.thumbs.slice(before).at(-1)).toEqual({
      left: 0,
      width: (280 / stripWidth(14, true)) * 100,
    });
  });

  it("shows the scrubber when the label makes a strip that fitted overflow", () => {
    const el = scroller(stripWidth(2, false), 280); // 256 px in a 280 px box: fits
    const chevron: Node = { parent: el as unknown as Node };
    mount(el, null);
    expect(state.thumbs.at(-1)).toBeNull();
    el.scrollWidth = stripWidth(2, true); // 298 px: overflows
    layout(chevron);
    expect(state.thumbs.at(-1)).not.toBeNull();
  });

  it("control: a card added to the scroller re-measures (09cd047's case)", () => {
    const el = scroller(stripWidth(7, false), 280);
    mount(el, { left: 0, width: (280 / stripWidth(7, false)) * 100 });
    el.scrollWidth = stripWidth(14, false);
    layout(el as unknown as Node);
    expect(state.thumbs.at(-1)).toEqual({ left: 0, width: (280 / stripWidth(14, false)) * 100 });
  });
});
