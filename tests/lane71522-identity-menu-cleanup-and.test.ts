// Lane 71522, findings 71393-1 and 71314-1 (test only).
//
// 71393-1: IdentityTrackMenu's effect cleanup sets `dead = true` (identity-track-menu.tsx), so an
// answer that lands after the menu unmounted is dropped. Right-click a row whose song is not in the
// store, then a second row before the answer: den-home.tsx's `e.stopPropagation()` means no closer
// fires, the key change unmounts the first menu, and without the flag its late refusal would toast
// and call onClose, closing the second row's menu. Harness: tests/lane8576-identity-menu-pending-
// dismiss.test.ts (component called as a function, React's hooks stubbed, `window` an EventTarget).
//
// 71314-1: a GET whose fetch rejects is re-sent after `sleep(transient * 500)` (spotify/client.ts).
// Without the sleep a blip under 3 s spends all 3 retries in milliseconds and the request fails.
// Harness: tests/adversarial/spotify-client.test.ts (scripted global fetch, fake timers).
import { afterAll, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  effects: [] as (() => void | (() => void))[],
  sets: [] as unknown[],
  resolve: null as null | ((v: unknown) => void),
  reject: null as null | ((e: unknown) => void),
  errors: [] as string[],
}));

vi.mock("react", async (orig) => {
  const real = await orig<typeof import("react")>();
  return {
    ...real,
    useEffect: (fn: () => void | (() => void)) => {
      state.effects.push(fn);
    },
    useLayoutEffect: () => {},
    useRef: (v: unknown) => ({ current: v }),
    useState: (v: unknown) => [v, (n: unknown) => void state.sets.push(n)],
  };
});
vi.mock("@/lib/toast", () => ({
  toast: { success: () => {}, error: (m: string) => state.errors.push(m) },
}));
vi.mock("@/components/user-context", () => ({ useUid: () => "u71522" }));
vi.mock("@/app/(app)/actions", () => ({
  trackMenuAction: () =>
    new Promise((res, rej) => {
      state.resolve = res;
      state.reject = rej;
    }),
  addToQueueAction: async () => ({ ok: true }),
  playFromPlaylistAction: async () => ({ ok: true }),
  playTrackAction: async () => ({ ok: true }),
  removeFromPlaylistAction: async () => ({ ok: true }),
  saveToLikedAction: async () => ({ ok: true }),
  playerSetPlayingAction: async () => ({ ok: true }),
}));
vi.mock("@/components/track-context-menu", async (orig) => {
  const real = await orig<typeof import("@/components/track-context-menu")>();
  return { ...real, TrackContextMenu: () => null };
});

const db = vi.hoisted(() => ({
  logSpotifyRequest: vi.fn(async () => {}),
  setSpotifyCooldownUntil: vi.fn(async () => {}),
  getApiLogSummary: vi.fn(async () => ({ windows: [] as { seconds: number; calls: number }[] })),
}));
vi.mock("@/lib/db", () => db);

const win = new EventTarget();
vi.stubGlobal("window", win);
vi.stubGlobal("requestAnimationFrame", (cb: () => void) => setTimeout(cb, 0));
vi.stubGlobal("cancelAnimationFrame", (h: ReturnType<typeof setTimeout>) => clearTimeout(h));

const { IdentityTrackMenu } = await import("@/components/identity-track-menu");
const { HttpClient } = await import("@/lib/spotify/client");

afterAll(() => {
  vi.unstubAllGlobals();
});

const tick = (ms = 10) => new Promise((r) => setTimeout(r, ms));

// Open the menu, let the opening right-click's frame pass, then unmount it (the effect's cleanup)
// with no closer firing, then `settle` the in-flight action.
async function openUnmountThen(settle: () => void) {
  state.effects = [];
  state.sets = [];
  state.errors = [];
  state.resolve = null;
  state.reject = null;
  let closed = 0;
  const out = IdentityTrackMenu({
    name: "Song",
    artist: "Artist",
    x: 10,
    y: 10,
    onClose: () => void closed++,
  });
  expect(out).toBeNull();
  const cleanups = state.effects.map((e) => e());
  await tick();
  for (const c of cleanups) if (typeof c === "function") c();
  settle();
  await tick();
  return { closed, errors: state.errors, opened: state.sets.some((s) => s !== null) };
}

describe("71393-1: an identity menu unmounted before its answer drops the answer", () => {
  it("a late refusal neither toasts nor closes (the next row's menu stays open)", async () => {
    const r = await openUnmountThen(() =>
      state.resolve?.({ ok: false, error: "That song isn't in your library" }),
    );
    expect(r.errors).toEqual([]);
    expect(r.closed).toBe(0);
    expect(r.opened).toBe(false);
  });

  it("a late rejection neither toasts nor closes", async () => {
    const r = await openUnmountThen(() => state.reject?.(new Error("transport")));
    expect(r.errors).toEqual([]);
    expect(r.closed).toBe(0);
  });

  it("control: a refusal while still mounted toasts and closes", async () => {
    state.effects = [];
    state.errors = [];
    let closed = 0;
    IdentityTrackMenu({ name: "Song", artist: "Artist", x: 10, y: 10, onClose: () => void closed++ });
    for (const e of state.effects) e();
    await tick();
    state.resolve?.({ ok: false, error: "nope" });
    await tick();
    expect(state.errors).toEqual(["nope"]);
    expect(closed).toBe(1);
  });
});

describe("71314-1: a GET's network-error retry waits 500 ms", () => {
  it("re-sends 500 ms after the failed fetch, not before", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(Date.UTC(2026, 11, 18, 12, 0, 0));
      const steps = [
        () => Promise.reject(new TypeError("fetch failed")),
        async () =>
          new Response(JSON.stringify({ v: 1 }), {
            status: 200,
            headers: { "content-type": "application/json" },
          }),
      ];
      let i = 0;
      const fetchFn = vi.fn(async () => {
        const step = steps[i++];
        if (!step) return new Response("unscripted call", { status: 599 });
        return step();
      });
      vi.stubGlobal("fetch", fetchFn as unknown as typeof fetch);
      const c = new HttpClient("tok");
      const res = { settled: false, value: undefined as unknown, error: undefined as unknown };
      const done = c.get<{ v: number }>("/x").then(
        (v) => {
          res.settled = true;
          res.value = v;
        },
        (e) => {
          res.settled = true;
          res.error = e;
        },
      );
      await vi.advanceTimersByTimeAsync(499);
      expect(fetchFn).toHaveBeenCalledTimes(1);
      expect(res.settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await done;
      expect(fetchFn).toHaveBeenCalledTimes(2);
      expect(res.error).toBeUndefined();
      expect(res.value).toEqual({ v: 1 });
    } finally {
      vi.useRealTimers();
    }
  });
});
