// Lane 7942, finding 7806-2 (lane 7806's client components audit; its red test extended here).
// The track right-click menu runs every action inside a transition (track-context-menu.tsx `run`:
// `start(async () => { const r = await fn(); ... })`) and awaited the server action bare. A
// TRANSPORT failure (deploy skew's "Server Action not found", a dropped connection, a platform
// timeout) rejects instead of answering {ok:false}, and "a rejection thrown inside a transition
// goes to the nearest error boundary, which replaced the whole of Home instead of showing a toast"
// (home-recovery.ts settleAction, burn review 2026-10-03 U1). The dock wraps every action in
// settleAction for exactly that reason. Two siblings without a transition left the same rejection
// unhandled with no toast: a playlist row's double-click play (track-list.tsx `play`) and the
// now-playing chip's tap toggle (now-playing.tsx, through the provider's `toggle`, which also
// skipped its "failed" release and refresh on a rejection).
//
// The components are called as functions with React's hooks stubbed (the repo has no DOM test
// environment): useTransition's start runs the action and keeps its promise, which is what React
// would hand to the error boundary on a rejection. Real: track-context-menu.tsx, track-list.tsx,
// now-playing.tsx, now-playing-context.tsx's provider `toggle`, np-change.ts, home-recovery.ts.
// Stubbed: the server actions (some reject as a dropped connection would), the toast, the uid,
// and fetch (the provider's refresh after a failed toggle polls /api/now-playing; it answers 503).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  transitions: [] as Promise<unknown>[],
  errors: [] as string[],
  successes: [] as string[],
  refs: [] as { current: unknown }[],
  // What useNowPlaying() answers; the chip and row-toggle tests put the real provider's value here.
  np: null as unknown,
}));

vi.mock("react", async (orig) => {
  const real = await orig<typeof import("react")>();
  return {
    ...real,
    useTransition: () => [
      false,
      (fn: () => Promise<void>) => {
        state.transitions.push(Promise.resolve().then(fn));
      },
    ],
    useEffect: () => {},
    useLayoutEffect: () => {},
    useRef: (v: unknown) => {
      const r = { current: v };
      state.refs.push(r);
      return r;
    },
    useState: (v: unknown) => [typeof v === "function" ? (v as () => unknown)() : v, () => {}],
    useMemo: (fn: () => unknown) => fn(),
    useCallback: (fn: unknown) => fn,
    useSyncExternalStore: () => false, // a touch device: the chip's tap toggles
  };
});
vi.mock("@/lib/toast", () => ({
  toast: {
    success: (m: string) => state.successes.push(m),
    error: (m: string) => state.errors.push(m),
    loading: () => {}, // lane 71792 (71787-12): the pending toast
  },
}));
vi.mock("@/components/user-context", () => ({ useUid: () => "u7942" }));
vi.mock("@/components/now-playing-context", async (orig) => {
  const real = await orig<typeof import("@/components/now-playing-context")>();
  return {
    ...real,
    useNowPlaying: () => state.np ?? { playOptimistic: () => {}, refresh: () => {} },
  };
});
vi.mock("@/app/(app)/actions", () => ({
  // A dropped connection: the server action's fetch rejects.
  addToQueueAction: () => Promise.reject(new TypeError("Failed to fetch")),
  playPlaylistTrackAction: () => Promise.reject(new TypeError("Failed to fetch")),
  playerSetPlayingAction: () => Promise.reject(new TypeError("Failed to fetch")),
  // The action's own failure shape (control).
  saveToLikedAction: async () => ({ ok: false, error: "Spotify said no" }),
  playTrackAction: async () => ({ ok: true }),
  playFromPlaylistAction: async () => ({ ok: true }),
  removeFromPlaylistAction: async () => ({ ok: true }),
}));

const { TrackContextMenu } = await import("@/components/track-context-menu");
const { TrackList } = await import("@/components/track-list");
const { NowPlaying } = await import("@/components/now-playing");
const { NowPlayingProvider } = await import("@/components/now-playing-context");

type El = { props?: Record<string, unknown> & { children?: unknown } };
function find(node: unknown, pred: (p: Record<string, unknown>) => boolean): El | null {
  if (!node || typeof node !== "object") return null;
  if (Array.isArray(node)) {
    for (const n of node) {
      const hit = find(n, pred);
      if (hit) return hit;
    }
    return null;
  }
  const el = node as El;
  if (el.props && pred(el.props)) return el;
  return find(el.props?.children, pred);
}
const findItem = (node: unknown, label: string) => find(node, (p) => p.label === label);

const track = {
  id: "t1",
  uri: "spotify:track:t1",
  title: "Song",
  artist: "Artist",
  album: "Album",
  albumImage: null,
  durationMs: 200_000,
} as unknown as Parameters<typeof TrackContextMenu>[0]["track"];

function click(label: string) {
  const el = TrackContextMenu({ track, x: 10, y: 10, onClose: () => {} });
  const item = findItem(el, label);
  const onClick = item?.props?.onClick as (() => void) | undefined;
  if (!onClick) throw new Error(`no item ${label}`);
  onClick();
  return state.transitions[state.transitions.length - 1];
}

// Rejections nobody handles. Node raises unhandledRejection after the microtask queue drains,
// so each test waits a macrotask before reading this.
const unhandled: unknown[] = [];
const onUnhandled = (e: unknown) => {
  unhandled.push(e);
};
const settle = () => new Promise((r) => setTimeout(r, 20));

// The real provider's value, its `playing` ref holding a playing song. The provider is called as
// a function; its second useRef is playingRef (now-playing-context.tsx: aliveRef, playingRef, ...).
const PLAYING = { track: { ...track }, isPlaying: true, progressMs: 30_000, durationMs: 200_000 };
let fetched: string[] = [];
function realProvider() {
  state.refs = [];
  const el = NowPlayingProvider({ children: null }) as unknown as {
    props: { value: Record<string, unknown> };
  };
  state.refs[1].current = PLAYING;
  return { ...el.props.value, playing: PLAYING };
}

beforeEach(() => {
  state.transitions = [];
  state.errors = [];
  state.successes = [];
  state.np = null;
  unhandled.length = 0;
  fetched = [];
  process.on("unhandledRejection", onUnhandled);
  vi.stubGlobal("window", { getSelection: () => null, matchMedia: () => ({ matches: false }) });
  vi.stubGlobal("fetch", async (url: RequestInfo | URL) => {
    fetched.push(String(url));
    return new Response("unavailable", { status: 503 });
  });
});
afterEach(() => {
  process.off("unhandledRejection", onUnhandled);
  vi.unstubAllGlobals();
});

describe("the track menu on a transport failure (7806-2)", () => {
  it("control: an action's own {ok:false} becomes a toast and the transition settles", async () => {
    await expect(click("Save to Liked Songs")).resolves.toBeUndefined();
    expect(state.errors).toEqual(["Spotify said no"]);
  });

  it("a dropped connection on Add to queue becomes a toast, and the transition does not reject into the error boundary", async () => {
    const settled = await click("Add to queue").then(
      () => "settled",
      (e: Error) => `rejected: ${e.message}`,
    );
    expect(settled).toBe("settled");
    expect(state.errors.length).toBe(1);
  });
});

describe("the menu's siblings on a transport failure (7806-2)", () => {
  it("a playlist row's double-click play: a dropped connection is a toast, not an unhandled rejection", async () => {
    const el = TrackList({ tracks: [track], duplicatePositions: [], playlistId: "p7942" });
    const row = find(el, (p) => typeof p.onDoubleClick === "function" && "onContextMenu" in p);
    if (!row) throw new Error("no row");
    (row.props!.onDoubleClick as () => void)();
    await settle();
    expect(unhandled.map(String)).toEqual([]);
    expect(state.errors).toEqual(["Couldn't reach the server — try again"]);
  });

  it("the now-playing chip's tap toggle: a dropped connection is a toast, the provider drops the flip and polls", async () => {
    state.np = realProvider();
    const el = NowPlaying();
    const chip = find(el, (p) => String(p["aria-label"] ?? "").startsWith("Now playing"));
    if (!chip) throw new Error("no chip");
    (chip.props!.onClick as () => void)();
    await settle();
    expect(unhandled.map(String)).toEqual([]);
    expect(state.errors).toEqual(["Couldn't reach the server — try again"]);
    // The "failed" release ran: refresh() polled for the real state.
    // production marks the poll after a failed action fresh (?fresh=1, past its 5 s answer memo)
    expect(fetched).toContain("/api/now-playing?fresh=1");
  });

  it("the playing row's Play/Pause button (same provider toggle): a toast, not an unhandled rejection", async () => {
    state.np = realProvider();
    const el = TrackList({ tracks: [track], duplicatePositions: [], playlistId: "p7942" });
    const btn = find(el, (p) => p["aria-label"] === "Pause" && typeof p.onClick === "function");
    if (!btn) throw new Error("no row toggle");
    (btn.props!.onClick as (e: { stopPropagation: () => void }) => void)({ stopPropagation: () => {} });
    await settle();
    expect(unhandled.map(String)).toEqual([]);
    expect(state.errors).toEqual(["Couldn't reach the server — try again"]);
  });
});
