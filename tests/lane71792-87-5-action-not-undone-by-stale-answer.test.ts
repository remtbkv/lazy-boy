// Lane 71792, finding 71787-5 (pending Rem): after an in-app play or pause the provider opens a 2 s
// window, and the first poll after it was applied as it stood. When Spotify's player state lagged
// the command past the window, the bar snapped back to the old song (or back to "playing") and,
// with the steady cadence at 15 s, stayed there until the next poll. Now an answer that
// contradicts the action is kept off the bar and asked again (fresh) a second later, up to three
// times, then applied whatever it says. The audit's run: out/np_flipback_known_answer.mjs in lane
// 71787's folder.
//
// Harness: tests/now-playing-provider.test.ts's, copied: the REAL NowPlayingProvider under
// react-dom against stubbed browser globals, a fetch stub that answers from a script, no Web Locks
// (the tab polls on its own).
import { act, createElement, useEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const UID = "aaaaaaaaaaaa";
const actions = vi.hoisted(() => ({ setPlaying: vi.fn(async (_playing: boolean) => ({ ok: true })) }));
// What the provider files to client_metrics, in order.
const recorded = vi.hoisted(() => ({ events: [] as { event: string; meta?: string }[] }));
vi.mock("@/app/(app)/actions", () => ({ playerSetPlayingAction: actions.setPlaying }));
vi.mock("@/lib/metrics-client", () => ({
  recordAppEvent: (event: string, meta?: string) => void recorded.events.push({ event, meta }),
}));
vi.mock("@/components/user-context", () => ({ useUid: () => UID }));

const { NowPlayingProvider, useNowPlaying } = await import("@/components/now-playing-context");
const { STEADY_MS } = await import("@/lib/now-playing-poll");
const STEADY = STEADY_MS + 500;
type Ctx = ReturnType<typeof useNowPlaying>;

const song = (id: string, progressMs = 30_000) => ({
  track: { id, title: id, artist: "x", albumImage: null },
  isPlaying: true,
  progressMs,
  durationMs: 600_000,
  context: null,
});
type Reply = ReturnType<typeof song> | null | "503" | "throw";

let urls: string[] = [];
let replies: Reply[] = [];
let fallback: Reply = song("A");
let ctx: Ctx;
let root: Root;
// The stub document dispatches its events (a test flips visibilityState and fires visibilitychange).
let doc: { visibilityState: string; dispatchEvent: (e: Event) => boolean };
let container: Element;

function Probe() {
  const v = useNowPlaying();
  useEffect(() => {
    ctx = v;
  });
  return null;
}

const listeners = () => ({ addEventListener: () => {}, removeEventListener: () => {} });
const storage = () => {
  const m = new Map<string, string>();
  return {
    getItem: (k: string) => m.get(k) ?? null,
    setItem: (k: string, v: string) => void m.set(k, v),
    removeItem: (k: string) => void m.delete(k),
    key: (i: number) => [...m.keys()][i] ?? null,
    get length() {
      return m.size;
    },
  };
};

/** Let `ms` pass, running the timers and the promises and renders they start. */
const pass = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));
/** The URLs asked from now on. */
const asked = () => urls.splice(0);
const mount = () => {
  root = createRoot(container);
  return act(async () => root.render(createElement(NowPlayingProvider, null, createElement(Probe))));
};

beforeEach(async () => {
  vi.useFakeTimers({ now: 1_800_000_000_000, toFake: ["Date", "setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
  urls = [];
  replies = [];
  fallback = song("A");
  actions.setPlaying.mockClear();
  actions.setPlaying.mockImplementation(async () => ({ ok: true }));
  recorded.events = [];
  const events = new EventTarget();
  doc = {
    visibilityState: "visible",
    activeElement: null,
    body: null,
    addEventListener: events.addEventListener.bind(events),
    removeEventListener: events.removeEventListener.bind(events),
    dispatchEvent: events.dispatchEvent.bind(events),
  } as typeof doc;
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("document", doc);
  vi.stubGlobal("window", { ...listeners(), HTMLIFrameElement: class {}, document: doc });
  vi.stubGlobal("navigator", {}); // no Web Locks: this tab polls on its own
  vi.stubGlobal("localStorage", storage());
  vi.stubGlobal("sessionStorage", storage());
  vi.stubGlobal("location", { reload: () => {} });
  vi.stubGlobal("requestAnimationFrame", (cb: (t: number) => void) => setTimeout(() => cb(Date.now()), 16));
  vi.stubGlobal("fetch", async (input: string) => {
    if (input.startsWith("/api/build")) return Response.json({});
    urls.push(input);
    const r = replies.length ? replies.shift()! : fallback;
    if (r === "throw") throw new TypeError("network");
    if (r === "503") return Response.json({ error: "unavailable" }, { status: 503 });
    return Response.json({ playing: r, u: UID });
  });
  container = { nodeType: 1, tagName: "DIV", namespaceURI: "http://www.w3.org/1999/xhtml", ownerDocument: doc, textContent: "", ...listeners() } as unknown as Element;
  await mount();
  await pass(0);
  expect(asked()).toEqual(["/api/now-playing"]); // the mount's poll is a plain one
  expect(ctx.playing?.track.id).toBe("A");
});

afterEach(async () => {
  await act(async () => root.unmount());
  vi.unstubAllGlobals();
  vi.useRealTimers();
});


const B = { id: "B", title: "B", artist: "x", albumImage: null };
const FRESH = "/api/now-playing?fresh=1";
const paused = (id: string) => ({ ...song(id), isPlaying: false });

describe("an answer that contradicts an in-app action (lane 71787, finding 5)", () => {
  it("a play of B: two stale answers naming A stay off the bar, each asked again fresh a second later", async () => {
    replies = [song("A"), song("A"), song("B", 3_000)];
    fallback = song("B", 3_000); // the steady poll after
    act(() => ctx.playOptimistic(B, 600_000, Date.now()));
    act(() => ctx.refresh()); // kicked inside the 2 s window: the poll lands at its end
    await pass(2_100);
    expect(asked()).toEqual([FRESH]); // A, still
    expect(ctx.playing?.track.id).toBe("B");
    await pass(1_000);
    expect(asked()).toEqual([FRESH]); // A again
    expect(ctx.playing?.track.id).toBe("B");
    await pass(1_000);
    expect(asked()).toEqual([FRESH]); // B: Spotify caught up
    expect(ctx.playing?.track.id).toBe("B");
    await pass(STEADY);
    expect(asked()).toEqual(["/api/now-playing"]); // back to the steady cadence, plain
    expect(ctx.playing?.track.id).toBe("B");
  });

  it("A answered four times: applied after three rechecks", async () => {
    fallback = song("A");
    act(() => ctx.playOptimistic(B, 600_000, Date.now()));
    act(() => ctx.refresh());
    await pass(2_100);
    await pass(1_000);
    await pass(1_000);
    expect(asked()).toEqual([FRESH, FRESH, FRESH]);
    expect(ctx.playing?.track.id).toBe("B");
    await pass(1_000);
    expect(asked()).toEqual([FRESH]);
    expect(ctx.playing?.track.id).toBe("A"); // Spotify's word, after ACTION_CONFIRM_TRIES
  });

  it("a pause that Spotify still reports as playing: the bar stays paused", async () => {
    await pass(13_500); // the steady poll at 15 s lands just after the pause's window
    replies = [song("A"), paused("A")];
    await act(async () => void (await ctx.toggle()));
    expect(ctx.playing?.isPlaying).toBe(false);
    await pass(2_100);
    expect(asked()).toEqual([FRESH]); // still playing, says Spotify
    expect(ctx.playing?.isPlaying).toBe(false);
    await pass(1_000);
    expect(asked()).toEqual([FRESH]); // paused
    expect(ctx.playing?.isPlaying).toBe(false);
  });

  it("a contradiction 10 s or more after the action is applied as it stands (control: both lines)", async () => {
    replies = ["503", song("A")];
    act(() => ctx.playOptimistic(B, 600_000, Date.now()));
    act(() => ctx.refresh());
    await pass(2_100);
    expect(asked()).toEqual([FRESH]); // 503: the backoff's first step is 12 s
    expect(ctx.playing?.track.id).toBe("B");
    await pass(12_000);
    expect(asked()).toEqual([FRESH]); // A, 14 s after the play: a change made elsewhere
    expect(ctx.playing?.track.id).toBe("A");
  });
});
