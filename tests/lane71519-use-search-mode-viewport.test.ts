// Lane 71519 (findings 71388-1, 71388-3 over use-search-mode.ts): two behaviors lane 70178's test
// could not see, held as known answers.
//  - 71388-1: --lb-vvh follows every visualViewport resize and scroll, one frame each. Lane
//    70178's vv stub drops listeners and its requestAnimationFrame never runs the callback, so a
//    hook that listened to neither event, or followed only the first one (raf never reset), passed.
//    Here the stub records listeners and frames queue until the test runs them: entering at 844,
//    the keyboard rising to 700 (resize) then 500 (scroll) must leave --lb-vvh at 700px then 500px.
//  - 71388-3: leaving search inside the 750 ms reveal pulse clears .den-reveal at once. Lane
//    70178's pulse test always waited out the 750 ms first, so a cleanup that only cleared the
//    timer left .den-reveal on #den-root and den.css replayed Home's row arrival animation.
// Same React stand-in as lane 70178's test: refs kept, an effect runs only when its deps change
// (cleanup first). Stubbed: document, window, visualViewport, requestAnimationFrame, timers.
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
const root = {
  classList: {
    add: (...c: string[]) => c.forEach((x) => classes.add(x)),
    remove: (...c: string[]) => c.forEach((x) => classes.delete(x)),
  },
  style: {
    setProperty: (k: string, v: string) => void vars.set(k, v),
    removeProperty: (k: string) => void vars.delete(k),
  },
};
const listeners = new Map<string, Set<() => void>>();
const vv = {
  height: 844,
  scale: 1,
  addEventListener: (t: string, f: () => void) => {
    if (!listeners.has(t)) listeners.set(t, new Set());
    listeners.get(t)!.add(f);
  },
  removeEventListener: (t: string, f: () => void) => void listeners.get(t)?.delete(f),
};
/** Frames requested and not yet run or cancelled, by id. */
const frames = new Map<number, () => void>();
let nextFrame = 1;
vi.stubGlobal("document", {
  getElementById: (id: string) => (id === "den-root" ? root : null),
  documentElement: { clientHeight: 844 },
});
vi.stubGlobal("window", { visualViewport: vv, innerHeight: 844, location: { search: "" } });
vi.stubGlobal("requestAnimationFrame", (f: () => void) => {
  const id = nextFrame++;
  frames.set(id, f);
  return id;
});
vi.stubGlobal("cancelAnimationFrame", (id: number) => void frames.delete(id));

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
/** The visual viewport reports a new height through one event of this type. */
function fire(type: "resize" | "scroll", height: number) {
  vv.height = height;
  for (const f of listeners.get(type) ?? []) f();
}
/** The browser paints: every pending frame callback runs once. */
function runFrames() {
  const due = [...frames.values()];
  frames.clear();
  for (const f of due) f();
}

beforeEach(async () => {
  // Timers only: vitest's default set also replaces requestAnimationFrame, hiding the frame queue.
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  vi.resetModules(); // a fresh module: no remembered keyboard height, so this is a first open
  ({ useSearchMode: runSearchMode } = await import("@/app/(app)/use-search-mode"));
  R.slots = [];
  R.cleanups.clear();
  classes.clear();
  vars.clear();
  listeners.clear();
  frames.clear();
  vv.height = 844;
});
afterEach(() => {
  unmount();
  vi.useRealTimers();
});

describe("71519: search mode follows the visual viewport and ends the reveal on leaving", () => {
  it("71388-1: --lb-vvh follows the keyboard rising through a resize then a scroll event", () => {
    render(false, false);
    render(true, true); // first open: focus lands at 844, keyboard not yet reported
    expect(vars.get("--lb-vvh")).toBe("844px");
    fire("resize", 700);
    runFrames();
    expect(vars.get("--lb-vvh")).toBe("700px");
    fire("scroll", 500);
    runFrames();
    expect(vars.get("--lb-vvh")).toBe("500px");
  });

  it("71388-3: Cancel inside the 750 ms pulse removes .den-reveal at once", () => {
    render(false, false);
    render(true, true); // entering arms the pulse
    expect(classes.has("den-reveal")).toBe(true);
    vi.advanceTimersByTime(100);
    render(false, false); // Cancel
    expect(classes.has("den-reveal")).toBe(false);
    vi.advanceTimersByTime(1000);
    expect(classes.has("den-reveal")).toBe(false);
  });
});
