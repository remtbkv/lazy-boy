// Lane 70926, finding 70859-1 (repro from lane 70859). CleanProgressWatcher's tick() (clean-progress.tsx)
// has try/finally and no catch, and is called as `tick();` and `setInterval(tick, 1000)`, neither of
// which handles a rejection. poll() caught the fetch but not `await res.json()`, so a 2xx answer whose
// body is not JSON rejected tick() once per poll and the rejection went unhandled (each one a js-error
// beacon, filling metrics-client's 5-per-view budget). The body read now catches to null and the poll
// returns, so polling goes on and a later JSON answer is still read.
//
// Harness copied from tests/lane7943-clean-watcher-503-backoff.test.ts: the component is called as a
// function with React's hooks stubbed (no DOM test environment). Real: clean-progress.tsx,
// lib/clean-progress.ts, lib/user-storage.ts. Stubbed: fetch, localStorage, window listeners, uid, toast.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const UID = "ownerownerow";
const state = vi.hoisted(() => ({ calls: 0, body: "" }));

vi.mock("react", async (orig) => {
  const real = await orig<typeof import("react")>();
  return {
    ...real,
    useEffect: (fn: () => void | (() => void)) => {
      fn();
    },
    useLayoutEffect: (fn: () => void | (() => void)) => {
      fn();
    },
    useRef: (v: unknown) => ({ current: v }),
    useState: (v: unknown) => [v, () => {}],
  };
});
vi.mock("@/components/user-context", () => ({ useUid: () => "ownerownerow" }));
vi.mock("@/lib/toast", () => ({ toast: { success: () => {}, error: () => {} } }));

const store = new Map<string, string>();
const unhandled: unknown[] = [];
const onUnhandled = (reason: unknown) => void unhandled.push(reason);

beforeEach(() => {
  vi.useFakeTimers();
  state.calls = 0;
  unhandled.length = 0;
  store.clear();
  // Take over unhandled rejections for the test so they are counted here instead of failing the
  // run as vitest's "Unhandled Rejection" (removed again in afterEach).
  process.on("unhandledRejection", onUnhandled);
  vi.stubGlobal("localStorage", {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => void store.set(k, v),
    removeItem: (k: string) => void store.delete(k),
  });
  vi.stubGlobal("window", { addEventListener: () => {}, removeEventListener: () => {} });
  vi.stubGlobal("fetch", async () => {
    state.calls++;
    return new Response(state.body, { status: 200, headers: { "content-type": "text/html" } });
  });
});
afterEach(() => {
  process.off("unhandledRejection", onUnhandled);
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const { CleanProgressWatcher } = await import("@/components/clean-progress");

// Let pending microtasks and Node's unhandled-rejection check run with real timers.
const settle = async () => {
  vi.useRealTimers();
  await new Promise((r) => setTimeout(r, 50));
};

describe("70859-1: a 200 with a non-JSON body", () => {
  it("control: a running task as JSON raises no unhandled rejection", async () => {
    state.body = JSON.stringify({ status: "running" });
    store.set(`clean:active@${UID}`, JSON.stringify({ taskId: "task-1", playlistId: "pl-1" }));
    CleanProgressWatcher();
    await vi.advanceTimersByTimeAsync(5_000);
    await settle();
    expect(state.calls).toBeGreaterThanOrEqual(5);
    expect(unhandled).toHaveLength(0);
  });

  it("polls answered with an HTML page leave no unhandled rejection, polling goes on, and a later done clears the pill", async () => {
    state.body = "<html><body>An error occurred</body></html>";
    store.set(`clean:active@${UID}`, JSON.stringify({ taskId: "task-1", playlistId: "pl-1" }));
    CleanProgressWatcher();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(state.calls).toBeGreaterThanOrEqual(5); // still polling once a second
    expect(store.has(`clean:active@${UID}`)).toBe(true); // still active

    state.body = JSON.stringify({ status: "done", result: { changed: false } });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(store.has(`clean:active@${UID}`)).toBe(false); // the done answer cleared it
    const after = state.calls;
    await vi.advanceTimersByTimeAsync(3_000);
    expect(state.calls).toBe(after); // and stopped the interval
    await settle();
    expect(unhandled).toHaveLength(0);
  });
});
