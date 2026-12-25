// Lane 70232, finding 70208-6 (lane 70208's hand-mutant pass over the track menus and the now-playing chip).
// The header chip (src/components/now-playing.tsx) was driven by tests only for a refused or rejected toggle
// (lane7942), so its toggle state and its display passed every test when broken: a tap could leave the
// ticker running while paused, hand the provider no position (the bar jumps back to the last poll), or
// leave the chip disabled; the bar, the clamp, the art-wait swap and the live ring were unchecked too.
// Each case below passes at main and fails on the lane 70208 mutant it names (Mnn = that lane's
// mutants.py id); the control stays green on all of them.
//
// Same harness as lane7942 and lane70208: the component is called as a function with React's hooks
// stubbed (the repo has no DOM test environment). useState answers a seeded value per call index and
// records each setter call as [index, value]; useRef and useEffect are recorded so a test can read or run
// them. Real: now-playing.tsx, hover-scroll.tsx. Stubbed: the toast, useNowPlaying, `window`.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { copy, like } from "./copy-text";

const state = vi.hoisted(() => ({
  si: 0,
  seed: {} as Record<number, unknown>,
  sets: [] as [number, unknown][],
  refs: [] as { current: unknown }[],
  effects: [] as (() => void | (() => void))[],
  canHover: false,
  errors: [] as unknown[],
  toggleAnswer: null as { ok: boolean; error?: string } | null,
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
    useSyncExternalStore: () => state.canHover,
  };
});
vi.mock("@/lib/toast", () => ({
  toast: {
    success: () => {},
    error: (m: unknown) => state.errors.push(m),
  },
}));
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
const find = (node: unknown, pred: (e: El) => boolean) => findAll(node, pred)[0] ?? null;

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
const npCalls: unknown[][] = [];
const PLAY = { track, isPlaying: true, progressMs: 50_000, durationMs: 200_000 };
const npStub = (playing: unknown = PLAY) => ({
  playing,
  toggle: async (p?: number) => {
    npCalls.push(["toggle", p]);
    return state.toggleAnswer ?? { ok: true };
  },
});

// NowPlaying's useState order: pos 0, pending 1, boxW 2, shown 3. useRef: sizer 0, base 1, shownId 2.
// useEffect: shown-swap 0, measure 1, re-anchor 2, ticker 3.
const chip = (seed: Record<number, unknown> = {}) => render(() => NowPlaying(), { 0: 50_000, ...seed });
const chipButton = (el: unknown) => find(el, (e) => like("SH8").test(String(e.props?.["aria-label"] ?? "")))!;
type Base = { progressMs: number; isPlaying: boolean };

beforeEach(() => {
  state.errors = [];
  state.toggleAnswer = null;
  state.canHover = false;
  npCalls.length = 0;
  state.np = npStub();
  vi.stubGlobal("window", { matchMedia: () => ({ matches: false }) });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("now-playing.tsx: the chip's toggle and display (finding 70208-6)", () => {
  it("control: the chip names the playing song and is enabled at rest", () => {
    const button = chipButton(chip());
    expect(button.props!["aria-label"]).toBe(copy("SH8", { title: "Song", artist: "Artist" }));
    expect(button.props!.disabled).toBe(false);
  });

  it("M37 M38 M40: a tap freezes the ticker at the shown position, toggles from there, and releases pending", async () => {
    const el = chip();
    (chipButton(el).props!.onClick as () => void)();
    expect((state.refs[1].current as Base).isPlaying).toBe(false);
    expect((state.refs[1].current as Base).progressMs).toBe(50_000);
    await flush();
    expect(npCalls).toEqual([["toggle", 50_000]]);
    expect(setsOf(1)).toEqual([true, false]);
    expect(state.errors).toEqual([]);
  });

  it("M37: a tap while paused resumes the ticker", async () => {
    state.np = npStub({ ...PLAY, isPlaying: false });
    (chipButton(chip()).props!.onClick as () => void)();
    expect((state.refs[1].current as Base).isPlaying).toBe(true);
    await flush();
  });

  it("M42: the progress bar is the played fraction", () => {
    const bar = find(chip(), (e) => typeof (e.props?.style as { width?: unknown })?.width === "string");
    expect((bar!.props!.style as { width: string }).width).toBe("25%");
  });

  // The live ring went on Rem's word (Dec 24, lane 72781); the phone's paused art is dimmed instead.
  it("M46: the art is dimmed on the phone while paused, not while playing", () => {
    const dim = (el: unknown) => findAll(el, (e) => String(e.props?.className ?? "").includes("opacity-60")).length;
    expect(dim(chip())).toBe(0);
    state.np = npStub({ ...PLAY, isPlaying: false });
    expect(dim(chip())).toBe(1);
  });

  it("M43: a poll of the same song swaps at once; a new song with art waits for the art", () => {
    const pending = new Promise<void>(() => {});
    vi.stubGlobal("window", {
      matchMedia: () => ({ matches: false }),
      Image: class {
        src = "";
        decode() {
          return pending;
        }
      },
    });
    chip({ 3: track });
    state.sets = [];
    const cleanup = state.effects[0]() as (() => void) | undefined;
    expect(setsOf(3)).toEqual([track]);
    cleanup?.();
    chip({ 3: { ...track, id: "old" } });
    state.sets = [];
    const cleanup2 = state.effects[0]() as (() => void) | undefined;
    expect(setsOf(3)).toEqual([]);
    cleanup2?.();
  });

  it("M44 M45: the ticker holds still while paused and stops at the song's end", () => {
    vi.useFakeTimers();
    chip();
    state.refs[1].current = { progressMs: 1_000, at: Date.now(), isPlaying: false };
    state.sets = [];
    const stop = state.effects[3]() as () => void;
    vi.advanceTimersByTime(1000);
    expect(setsOf(0)).toEqual([]);
    state.refs[1].current = { progressMs: 199_500, at: Date.now(), isPlaying: true };
    vi.advanceTimersByTime(1000);
    expect(setsOf(0)).toEqual([200_000]);
    stop();
  });
});
