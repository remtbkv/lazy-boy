// Lane 71513, findings 71391-3, 71391-4 and 71391-5 (lane 71391's seeded mutant sample of the now-playing
// chip). Three behaviors of the header chip (src/components/now-playing.tsx) passed every test when broken:
// a superseded song's late art decode could still swap the chip to that song (71391-3), the re-anchor effect
// could skip setting the bar's position, so a song first seen paused showed an empty bar (71391-4), and the
// phone art's paused dimming could be inverted (71391-5). Each case passes at main and fails on the mutant
// it names.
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

type El = { type?: unknown; key?: unknown; props?: Record<string, unknown> & { children?: unknown } };
function findAll(node: unknown, pred: (e: El) => boolean, out: El[] = []): El[] {
  if (!node || typeof node !== "object") return out;
  if (Array.isArray(node)) {
    for (const n of node) findAll(n, pred, out);
    return out;
  }
  const el = node as El;
  if (el.props && pred(el)) out.push(el);
  findAll(el.props?.children, pred, out);
  return out;
}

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
  id: "A",
  uri: "spotify:track:A",
  title: "Song A",
  artist: "Artist",
  album: "Album",
  albumImage: "a.jpg",
  durationMs: 200_000,
};
const trackB = { ...track, id: "B", uri: "spotify:track:B", title: "Song B", albumImage: "b.jpg" };
const PLAY = { track, isPlaying: true, progressMs: 50_000, durationMs: 200_000 };
const npStub = (playing: unknown = PLAY) => ({ playing, toggle: async () => ({ ok: true }) });

// NowPlaying's useState order: pos 0, pending 1, boxW 2, shown 3. useRef: sizer 0, base 1, shownId 2.
// useEffect: shown-swap 0, measure 1, re-anchor 2, ticker 3.
const chip = (seed: Record<number, unknown> = {}) => render(() => NowPlaying(), { 0: 50_000, ...seed });

// A window whose Image.decode() answers a promise the test resolves.
function deferredDecode() {
  let resolve: () => void = () => {};
  const decoded = new Promise<void>((r) => {
    resolve = r;
  });
  vi.stubGlobal("window", {
    matchMedia: () => ({ matches: false }),
    Image: class {
      src = "";
      decode() {
        return decoded;
      }
    },
  });
  return () => resolve();
}

beforeEach(() => {
  state.np = npStub();
  vi.stubGlobal("window", { matchMedia: () => ({ matches: false }) });
});
afterEach(() => {
  vi.unstubAllGlobals();
});

describe("now-playing.tsx: superseded art decode, re-anchor, paused dimming (findings 71391-3/4/5)", () => {
  it("control: B's decode landing while B is still current swaps the chip to B", async () => {
    const resolve = deferredDecode();
    state.np = npStub({ ...PLAY, track: trackB });
    chip({ 3: track });
    state.sets = [];
    const cleanup = state.effects[0]() as (() => void) | undefined;
    expect(setsOf(3)).toEqual([]);
    resolve();
    await flush();
    expect(setsOf(3)).toEqual([trackB]);
    cleanup?.();
  });

  it("71391-3: B's decode landing after B was superseded leaves the chip alone", async () => {
    const resolve = deferredDecode();
    state.np = npStub({ ...PLAY, track: trackB });
    chip({ 3: track });
    state.sets = [];
    const cleanup = state.effects[0]() as (() => void) | undefined;
    // The next song arrives: React runs B's cleanup before the effect for C.
    cleanup?.();
    resolve();
    await flush();
    expect(setsOf(3)).toEqual([]);
    expect(state.refs[2].current).toBe("A");
  });

  it("71391-4: a song first seen paused anchors the bar at its reported position", () => {
    state.np = npStub({ ...PLAY, isPlaying: false });
    chip({ 0: 0 });
    state.sets = [];
    state.effects[2]();
    expect(setsOf(0)).toEqual([50_000]);
    expect(state.refs[1].current).toMatchObject({ progressMs: 50_000, isPlaying: false });
  });

  it("71391-5: the phone art is full while playing and dimmed while paused", () => {
    const art = (el: unknown) =>
      findAll(el, (e) => e.type === "img" && String(e.props?.className ?? "").includes("size-8"));
    const playing = art(chip());
    expect(playing).toHaveLength(1);
    expect(String(playing[0].props!.className)).not.toContain("opacity-60");
    state.np = npStub({ ...PLAY, isPlaying: false });
    const paused = art(chip());
    expect(paused).toHaveLength(1);
    expect(String(paused[0].props!.className)).toContain("opacity-60");
  });
});
