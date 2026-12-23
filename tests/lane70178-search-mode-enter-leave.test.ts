// Lane 70178 (hand mutants over use-search-mode.ts): phone search mode's enter and leave, the
// driven dismiss height and the reveal pulse, held as known answers. Lane 8336's test holds the
// remembered keyboard height only; its stubs drop classList and re-run every effect, so a hook
// that never entered or never left the mode passed it.
//  - inactive: #den-root never carries .den-searching (den.css hides the header and the home
//    bands under it on a phone);
//  - entering adds .den-searching, leaving removes it;
//  - the keyboard leaving drives --lb-vvh to the full window height at once (the dismiss glide);
//  - the reveal pulse (.den-reveal, ~750 ms) arms on entering and on the keyboard leaving, never
//    on the keyboard rising while typing, and ends after 750 ms;
//  - ?reveal=curtain selects the curtain variant.
// The hook is called as a function under a small React stand-in that keeps refs and runs an
// effect only when its deps change (cleanup first), as React does. Stubbed: document, window,
// requestAnimationFrame, timers (vitest fake timers).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const R = vi.hoisted(() => ({
  slots: [] as unknown[],
  i: 0,
  cleanups: new Map<number, () => void>(),
}));

vi.mock("react", async (orig) => {
  const real = await orig<typeof import("react")>();
  return {
    ...real,
    useRef: (v: unknown) => {
      const i = R.i++;
      if (!(i in R.slots)) R.slots[i] = { current: v };
      return R.slots[i];
    },
    useEffect: (fn: () => void | (() => void), deps?: unknown[]) => {
      const i = R.i++;
      const prev = R.slots[i] as unknown[] | undefined;
      const changed = !prev || !deps || deps.length !== prev.length || deps.some((d, k) => !Object.is(d, prev[k]));
      if (!changed) return;
      R.slots[i] = deps;
      R.cleanups.get(i)?.();
      R.cleanups.delete(i);
      const c = fn();
      if (typeof c === "function") R.cleanups.set(i, c);
    },
  };
});

const classes = new Set<string>();
const vars = new Map<string, string>();
const writes: string[] = [];
const root = {
  classList: {
    add: (...c: string[]) => c.forEach((x) => classes.add(x)),
    remove: (...c: string[]) => c.forEach((x) => classes.delete(x)),
  },
  style: {
    setProperty: (k: string, v: string) => {
      vars.set(k, v);
      if (k === "--lb-vvh") writes.push(v);
    },
    removeProperty: (k: string) => void vars.delete(k),
  },
};
const vv = { height: 844, scale: 1, addEventListener: () => {}, removeEventListener: () => {} };
const loc = { search: "" };
vi.stubGlobal("document", {
  getElementById: (id: string) => (id === "den-root" ? root : null),
  documentElement: { clientHeight: 844 },
});
vi.stubGlobal("window", { visualViewport: vv, innerHeight: 844, location: loc });
vi.stubGlobal("requestAnimationFrame", () => 1);
vi.stubGlobal("cancelAnimationFrame", () => {});

type Hook = typeof import("@/app/(app)/use-search-mode").useSearchMode;
let runSearchMode: Hook;

/** One render of the hook's component. */
function render(active: boolean, keyboardUp: boolean) {
  R.i = 0;
  runSearchMode(active, keyboardUp);
}
/** The component unmounts. */
function unmount() {
  for (const c of R.cleanups.values()) c();
  R.cleanups.clear();
}

beforeEach(async () => {
  vi.useFakeTimers();
  vi.resetModules();
  ({ useSearchMode: runSearchMode } = await import("@/app/(app)/use-search-mode"));
  R.slots = [];
  R.cleanups.clear();
  classes.clear();
  vars.clear();
  writes.length = 0;
  vv.height = 844;
  vv.scale = 1;
  loc.search = "";
});
afterEach(() => {
  unmount();
  vi.useRealTimers();
});

describe("70178: phone search mode enters, leaves and pulses where it should", () => {
  it("inactive: no .den-searching and no --lb-vvh", () => {
    render(false, false);
    expect(classes.has("den-searching")).toBe(false);
    expect(vars.has("--lb-vvh")).toBe(false);
  });

  it("entering adds .den-searching, leaving removes it", () => {
    render(false, false);
    render(true, true);
    expect(classes.has("den-searching")).toBe(true);
    render(false, false);
    expect(classes.has("den-searching")).toBe(false);
  });

  it("the keyboard leaving drives --lb-vvh to the full window height at once", () => {
    vv.height = 500; // keyboard up
    render(true, true);
    expect(vars.get("--lb-vvh")).toBe("500px");
    render(true, false); // input blurred; visualViewport has not reported the dismissal yet
    expect(vars.get("--lb-vvh")).toBe("844px");
  });

  it("the reveal pulse arms on entering and on the keyboard leaving, not on the keyboard rising", () => {
    render(false, false);
    expect(classes.has("den-reveal")).toBe(false);
    render(true, false); // entering
    expect(classes.has("den-reveal")).toBe(true);
    vi.advanceTimersByTime(700);
    expect(classes.has("den-reveal")).toBe(true);
    vi.advanceTimersByTime(60);
    expect(classes.has("den-reveal")).toBe(false);
    render(true, true); // the keyboard rises: typing, no uncover
    expect(classes.has("den-reveal")).toBe(false);
    render(true, false); // the keyboard leaves
    expect(classes.has("den-reveal")).toBe(true);
  });

  it("?reveal=curtain selects the curtain variant", () => {
    loc.search = "?reveal=curtain";
    render(false, false);
    expect(classes.has("den-reveal-curtain")).toBe(true);
    expect(classes.has("den-reveal-stagger")).toBe(false);
  });
});
