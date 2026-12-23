// Lane 71500, findings 71391-1 and 71391-2 (lane 71391's seeded random mutant sample over the now-playing
// chip, src/components/now-playing.tsx). No test rendered the chip with nothing playing, though `playing` is
// null at every mount (now-playing-context.tsx `useState<Playing>(null)`) and on each 200-null poll, so
// mutants that make the chip throw on null survived; and no test let a new song's art decode resolve, so
// mutants that keep the previous song on the chip survived (lane70232's M43 checks only the pending decode).
// Each case names the lane 71391 mutants it fails on.
//
// Same harness as lane70232: the component is called as a function with React's hooks stubbed (the repo has
// no DOM test environment). useState answers a seeded value per call index and records each setter call as
// [index, value]; useRef and useEffect are recorded so a test can read or run them. Real: now-playing.tsx,
// hover-scroll.tsx. Stubbed: the toast, useNowPlaying, `window`.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  si: 0,
  seed: {} as Record<number, unknown>,
  sets: [] as [number, unknown][],
  refs: [] as { current: unknown }[],
  effects: [] as (() => void | (() => void))[],
  np: null as unknown,
  images: 0,
}));

vi.mock("react", async (orig) => {
  const real = await orig<typeof import("react")>();
  return {
    ...real,
    useEffect: (fn: () => void | (() => void)) => {
      state.effects.push(fn);
    },
    useLayoutEffect: () => {},
    useRef: (v: unknown) => {
      const r = { current: v };
      state.refs.push(r);
      return r;
    },
    useState: (v: unknown) => {
      const i = state.si++;
      const val = i in state.seed ? state.seed[i] : typeof v === "function" ? (v as () => unknown)() : v;
      return [val, (n: unknown) => void state.sets.push([i, n])];
    },
    useMemo: (fn: () => unknown) => fn(),
    useCallback: (fn: unknown) => fn,
    useSyncExternalStore: () => false,
  };
});
vi.mock("@/lib/toast", () => ({ toast: { success: () => {}, error: () => {} } }));
vi.mock("@/components/now-playing-context", () => ({ useNowPlaying: () => state.np }));

const { NowPlaying } = await import("@/components/now-playing");

// Render with fresh hook bookkeeping; `seed` answers useState by call index.
function render<T>(fn: () => T, seed: Record<number, unknown> = {}): T {
  state.si = 0;
  state.seed = seed;
  state.sets = [];
  state.refs = [];
  state.effects = [];
  return fn();
}
const setsOf = (i: number) => state.sets.filter(([k]) => k === i).map(([, v]) => v);
const flush = () => new Promise((r) => setTimeout(r, 10));

const track = {
  id: "t1",
  uri: "spotify:track:t1",
  title: "Song",
  artist: "Artist",
  album: "Album",
  albumImage: "art.jpg",
  durationMs: 200_000,
};
const PLAY = { track, isPlaying: true, progressMs: 50_000, durationMs: 200_000 };
const npStub = (playing: unknown = PLAY) => ({ playing, toggle: async () => ({ ok: true }) });

// NowPlaying's useState order: pos 0, pending 1, boxW 2, shown 3. useRef: sizer 0, base 1, shownId 2.
// useEffect: shown-swap 0, measure 1, re-anchor 2, ticker 3.
const chip = (seed: Record<number, unknown> = {}) => render(() => NowPlaying(), seed);

// An Image whose decode() resolves at once; counts constructions.
function stubImage() {
  vi.stubGlobal("window", {
    matchMedia: () => ({ matches: false }),
    Image: class {
      src = "";
      constructor() {
        state.images++;
      }
      decode() {
        return Promise.resolve();
      }
    },
  });
}

beforeEach(() => {
  state.images = 0;
  state.np = npStub();
  stubImage();
});
afterEach(() => {
  vi.unstubAllGlobals();
});

describe("now-playing.tsx: the chip with nothing playing (finding 71391-1)", () => {
  it(":105 :45 :48 :83: renders nothing, clears the shown song and leaves the ticker alone", () => {
    state.np = npStub(null);
    expect(chip()).toBeNull();
    state.sets = [];
    // The shown-swap effect: nothing playing shows nothing, with no art to wait for.
    const cleanup = state.effects[0]();
    expect(cleanup).toBeUndefined();
    expect(setsOf(3)).toEqual([null]);
    expect(state.refs[2].current).toBeUndefined();
    expect(state.images).toBe(0);
    // The re-anchor effect: no fresh data, so the ticker keeps its baseline and position.
    state.effects[2]();
    expect(setsOf(0)).toEqual([]);
    expect(state.refs[1].current).toEqual({ progressMs: 0, at: 0, isPlaying: false });
  });

  it(":105: a song still shown while the poll answers null renders nothing", () => {
    state.np = npStub(null);
    expect(chip({ 3: track })).toBeNull();
  });
});

describe("now-playing.tsx: a new song swaps in once its art decodes (finding 71391-2)", () => {
  it(":50 :54: the decoded art commits the new song to the chip", async () => {
    chip({ 3: { ...track, id: "old" } });
    expect(state.refs[2].current).toBe("old");
    state.sets = [];
    const cleanup = state.effects[0]() as () => void;
    expect(state.images).toBe(1);
    expect(setsOf(3)).toEqual([]);
    await flush(); // the decode resolves; the 800 ms fallback has not fired
    expect(setsOf(3)).toEqual([track]);
    expect(state.refs[2].current).toBe("t1");
    cleanup();
  });
});
