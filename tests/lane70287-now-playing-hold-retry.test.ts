// Lane 70287, finding 70287-2: a held empty answer is asked again within EMPTY_CONFIRM_MS, so a
// stop shows (and Home finishes the song) about a second after Spotify reports it. pollOnce
// returns the hold as `{ kind: "skipped", retryInMs: screened.retryInMs }`
// (src/components/now-playing-context.tsx:363); lane70160-now-playing-provider-wiring.test.ts
// checks that the first empty is held but never what follows it, so retryInMs as 60_000 passes
// the whole suite and the bar keeps a stopped song for a minute. Green at main 61d0d71, red on
// M283a (REPORT.md, Unit 3).
// Harness: lane70160-now-playing-provider-wiring.test.ts's, cut to the per-tab fallback leader
// (no BroadcastChannel). No network, no store, no Spotify.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const UID = "u70287";
const state = vi.hoisted(() => ({
  refs: [] as { current: unknown }[],
  effects: [] as (() => void | (() => void))[],
  shown: [] as unknown[],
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
    useState: (v: unknown) => [
      v,
      (x: unknown) => {
        state.shown.push(x);
        state.refs[1].current = x;
      },
    ],
    useCallback: (fn: unknown) => fn,
  };
});
vi.mock("@/components/user-context", () => ({ useUid: () => "u70287" }));
vi.mock("@/app/(app)/actions", () => ({ playerSetPlayingAction: async () => ({ ok: true }) }));

const song = (id: string) => ({
  track: { id, title: id, artist: "Artist", albumImage: null },
  isPlaying: true,
  progressMs: 23_000,
  durationMs: 162_106,
  context: null,
});

let answers: unknown[] = [];
let npCalls: number[] = [];

function memoryStorage() {
  const m = new Map<string, string>();
  return {
    get length() {
      return m.size;
    },
    key: (i: number) => [...m.keys()][i] ?? null,
    getItem: (k: string) => m.get(k) ?? null,
    setItem: (k: string, v: string) => void m.set(k, String(v)),
    removeItem: (k: string) => void m.delete(k),
  };
}

const T0 = 1_000_000;
beforeEach(() => {
  vi.useFakeTimers({ now: T0 });
  npCalls = [];
  vi.stubGlobal("localStorage", memoryStorage());
  vi.stubGlobal("sessionStorage", memoryStorage());
  vi.stubGlobal("document", { visibilityState: "visible", addEventListener: () => {}, removeEventListener: () => {} });
  vi.stubGlobal("window", { addEventListener: () => {}, removeEventListener: () => {} });
  vi.stubGlobal("location", { reload: () => {} });
  vi.stubGlobal("requestAnimationFrame", () => 0);
  vi.stubGlobal("navigator", {});
  vi.stubGlobal("BroadcastChannel", undefined);
  vi.stubGlobal("fetch", async (url: RequestInfo | URL) => {
    if (String(url) === "/api/build") return new Response("{}", { status: 200 });
    npCalls.push(Date.now());
    const playing = answers[Math.min(npCalls.length, answers.length) - 1];
    return new Response(JSON.stringify({ playing, u: UID }), { status: 200 });
  });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

async function mountLeader() {
  vi.resetModules();
  const { NowPlayingProvider } = await import("@/components/now-playing-context");
  state.refs = [];
  state.effects = [];
  state.shown = [];
  NowPlayingProvider({ children: null });
  for (const fn of state.effects) fn();
  await vi.advanceTimersByTimeAsync(0);
}

const shownIds = () => state.shown.map((s) => (s as ReturnType<typeof song> | null)?.track.id ?? null);

describe("70287-2 now-playing: the empty-answer hold asks again at once", () => {
  it("playback stops: the held empty is asked again within a second and the bar clears", async () => {
    answers = [song("A"), null, null];
    await mountLeader(); // the per-tab fallback leads and polls at once: A
    expect(shownIds()).toEqual(["A"]);
    await vi.advanceTimersByTimeAsync(17_000); // the 15 s steady poll (Phase 4a) answers empty (held), then the re-ask
    expect(npCalls.length).toBeGreaterThanOrEqual(3);
    expect(npCalls[2] - npCalls[1]).toBeLessThan(1_000);
    expect(shownIds()).toEqual(["A", null]);
  });

  it("control: a song that keeps playing stays shown and is polled at the steady cadence", async () => {
    answers = [song("A")];
    await mountLeader();
    await vi.advanceTimersByTimeAsync(17_000); // past one 15 s steady period (Phase 4a)
    expect(npCalls.length).toBeGreaterThanOrEqual(2);
    expect(shownIds().every((id) => id === "A")).toBe(true);
  });
});
