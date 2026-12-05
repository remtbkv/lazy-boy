// Lane 8336, finding 7912-4 (lane 7912's audit of the phone search mode). useSearchMode remembers
// "the keyboard's height from the last time it was up" from a visual-viewport reading well below
// the layout height, and the next open glides the results box straight to it. A pinch zoom also
// shrinks visualViewport.height (layout height / scale), and the (app) layout allows zoom, so a
// zoomed reading with no keyboard used to be stored as a keyboard height. The hook now records a
// height only while the viewport is unzoomed (scale 1, within float tolerance).
//
// The hook is called as a function with React's effects run at once (the repo has no DOM test
// environment). Real: use-search-mode.ts's effects and its module-level lastKbHeight, re-imported
// fresh per test. Stubbed: document (#den-root, the layout height), window.visualViewport,
// requestAnimationFrame.
import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ cleanups: [] as (() => void)[] }));

vi.mock("react", async (orig) => {
  const real = await orig<typeof import("react")>();
  return {
    ...real,
    useEffect: (fn: () => void | (() => void)) => {
      const c = fn();
      if (typeof c === "function") state.cleanups.push(c);
    },
    useRef: (v: unknown) => ({ current: v }),
  };
});

const writes: string[] = [];
const root = {
  classList: { add: () => {}, remove: () => {} },
  style: {
    setProperty: (k: string, v: string) => {
      if (k === "--lb-vvh") writes.push(v);
    },
    removeProperty: () => {},
  },
};
const vv = { height: 844, scale: 1, addEventListener: () => {}, removeEventListener: () => {} };
vi.stubGlobal("document", {
  getElementById: (id: string) => (id === "den-root" ? root : null),
  documentElement: { clientHeight: 844 },
});
vi.stubGlobal("window", {
  visualViewport: vv,
  innerHeight: 844,
  location: { search: "" },
});
vi.stubGlobal("requestAnimationFrame", () => 1);
vi.stubGlobal("cancelAnimationFrame", () => {});

type Hook = typeof import("@/app/(app)/use-search-mode").useSearchMode;
// Bound under a non-hook name: the tests call it as a plain function, outside any component.
let runSearchMode: Hook;

beforeEach(async () => {
  // lastKbHeight is module-level: a fresh module per test starts with no remembered height.
  vi.resetModules();
  ({ useSearchMode: runSearchMode } = await import("@/app/(app)/use-search-mode"));
  writes.length = 0;
});

function leave() {
  for (const c of state.cleanups.splice(0)) c();
}

/** One search-mode session read at the given viewport, then left. */
function session(height: number, scale: number, keyboardUp: boolean) {
  vv.height = height;
  vv.scale = scale;
  runSearchMode(true, keyboardUp);
  leave();
}

/** The next open, unzoomed and full height (focus flips mode and keyboard together):
 *  the --lb-vvh writes it makes. */
function nextOpen(): string[] {
  vv.height = 844;
  vv.scale = 1;
  writes.length = 0;
  runSearchMode(true, true);
  const out = [...writes];
  leave();
  return out;
}

describe("7912-4 remembered keyboard height under pinch zoom", () => {
  it("a zoomed reading with no keyboard is not used as the next open's target", () => {
    // Search mode on, keyboard down, page pinch-zoomed to 1.6x: the visual viewport reads 528.
    session(844 / 1.6, 1.6, false);
    // No keyboard height was ever observed, so the hook's own rule applies: "Without a
    // remembered height the events remain the only source" — no driven target.
    expect(nextOpen()).toEqual(["844px"]);
  });

  it("a zoomed reading does not overwrite a keyboard height recorded unzoomed", () => {
    session(500, 1, true); // a real keyboard: 844 - 344
    session(844 / 1.6, 1.6, false); // later, zoomed with no keyboard: reads 528
    expect(nextOpen()).toEqual(["844px", "500px"]);
  });

  it("control: an unzoomed keyboard reading is still the next open's target", () => {
    session(500, 1, true);
    expect(nextOpen()).toEqual(["844px", "500px"]);
  });

  it("control: a scale within float tolerance of 1 still counts as unzoomed", () => {
    session(500, 1.0000001, true);
    expect(nextOpen()).toEqual(["844px", "500px"]);
  });
});
