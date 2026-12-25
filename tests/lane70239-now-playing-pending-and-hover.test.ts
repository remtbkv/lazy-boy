// Lane 70239 review of 86c1bb1 (finding 70208-6). Two chip rules no test holds, each a one-line
// mutant that passes every related test:
// - E1 `disabled={pending}` as `disabled={false}`: a second tap while a toggle is in flight sends a
//   second toggle (a double tap plays and pauses again). The lane's case only checks pending is
//   released (setPending true then false), not that the chip is disabled meanwhile.
// - E2 `if (!canHover) toggle();` as `toggle();`: on a pointer device a click on the chip toggles
//   playback, where the component says the chip is a display there. Every lane 70232 case runs
//   with canHover false.
// Green at main, red on E1 and E2 respectively. Harness: lane 70232's.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { like } from "./copy-text";

const state = vi.hoisted(() => ({
  si: 0,
  seed: {} as Record<number, unknown>,
  canHover: false,
  toggles: [] as unknown[],
}));

vi.mock("react", async (orig) => {
  const real = await orig<typeof import("react")>();
  return {
    ...real,
    useEffect: () => {},
    useLayoutEffect: () => {},
    useRef: (v: unknown) => ({ current: v }),
    useState: (v: unknown) => {
      const i = state.si++;
      return [i in state.seed ? state.seed[i] : typeof v === "function" ? (v as () => unknown)() : v, () => {}];
    },
    useMemo: (fn: () => unknown) => fn(),
    useCallback: (fn: unknown) => fn,
    useSyncExternalStore: () => state.canHover,
  };
});
vi.mock("@/lib/toast", () => ({ toast: { success: () => {}, error: () => {} } }));
vi.mock("@/components/now-playing-context", () => ({
  useNowPlaying: () => ({
    playing: { track, isPlaying: true, progressMs: 50_000, durationMs: 200_000 },
    toggle: async (p?: number) => {
      state.toggles.push(p);
      return { ok: true };
    },
  }),
}));

const track = { id: "t1", uri: "spotify:track:t1", title: "Song", artist: "Artist", album: "Album", albumImage: "art.jpg", durationMs: 200_000 };
const { NowPlaying } = await import("@/components/now-playing");

type El = { props?: Record<string, unknown> & { children?: unknown } };
function find(node: unknown, pred: (e: El) => boolean): El | null {
  if (!node || typeof node !== "object") return null;
  if (Array.isArray(node)) {
    for (const n of node) {
      const hit = find(n, pred);
      if (hit) return hit;
    }
    return null;
  }
  const el = node as El;
  if (el.props && pred(el)) return el;
  return find(el.props?.children, pred);
}
// NowPlaying's useState order: pos 0, pending 1, boxW 2, shown 3.
const chip = (seed: Record<number, unknown>) => {
  state.si = 0;
  state.seed = { 0: 50_000, 3: track, ...seed };
  return find(NowPlaying(), (e) => [like("SH7"), like("SH8")].some((l) => l.test(String(e.props?.["aria-label"] ?? ""))))!;
};

beforeEach(() => {
  state.canHover = false;
  state.toggles = [];
  vi.stubGlobal("window", { matchMedia: () => ({ matches: false }) });
});
afterEach(() => vi.unstubAllGlobals());

describe("now-playing.tsx: the chip while a toggle is pending, and on a pointer device (review 70239)", () => {
  it("E1: the chip is disabled while a toggle is in flight, enabled at rest", () => {
    expect(chip({ 1: true }).props!.disabled).toBe(true);
    expect(chip({ 1: false }).props!.disabled).toBe(false);
  });

  it("E2: a click on a pointer device toggles nothing; a tap on touch toggles", async () => {
    state.canHover = true;
    // Since lanes 71792 (71787-10) and 71794 (71779 C2) the chip there is the song's link to Spotify, with no
    // click handler at all.
    expect(chip({}).props!.href).toMatch(/^https:\/\/open\.spotify\.com\/track\//);
    expect(chip({}).props!.onClick).toBeUndefined();
    expect(state.toggles).toEqual([]);
    state.canHover = false;
    (chip({}).props!.onClick as () => void)();
    await new Promise((r) => setTimeout(r, 10));
    expect(state.toggles).toEqual([50_000]);
  });
});
