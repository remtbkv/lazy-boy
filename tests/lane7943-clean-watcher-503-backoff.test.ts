// Lane 7943, finding 7806-3 (test from lane 7806, the client components logic audit).
// CleanProgressWatcher polls /api/tasks/[id] once a second while a clean's reconcile is active.
// The gate's 503 "unavailable" (require-user.ts: `{ status: 503, headers: { "retry-after": "5" } }`)
// is a store blip that lasts as long as the store does; before the fix every answer but a 404 or
// a terminal task left the 1 s interval as it was (clean-progress.tsx `if (!res.ok) return;`), so
// a tab sent one gated invocation a second for the whole outage, ignoring the Retry-After it was
// sent. The watcher now waits out a 503's Retry-After and goes back to one poll a second once an
// answer is ok.
//
// The component is called as a function with React's hooks stubbed (the repo has no DOM test
// environment): useEffect runs its body once, the way the mounted watcher's effect runs. Real:
// clean-progress.tsx, lib/clean-progress.ts, lib/user-storage.ts. Stubbed: fetch (the gate's 503,
// then a running task), localStorage and window listeners, the uid, the toast.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const UID = "ownerownerow";
const state = vi.hoisted(() => ({ calls: 0, status: 503 }));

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
beforeEach(() => {
  vi.useFakeTimers();
  state.calls = 0;
  state.status = 503;
  store.clear();
  vi.stubGlobal("localStorage", {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => void store.set(k, v),
    removeItem: (k: string) => void store.delete(k),
  });
  vi.stubGlobal("window", { addEventListener: () => {}, removeEventListener: () => {} });
  vi.stubGlobal("fetch", async () => {
    state.calls++;
    return new Response(
      state.status === 503 ? JSON.stringify({ error: "unavailable", retry: true }) : JSON.stringify({ status: "running" }),
      { status: state.status, headers: { "retry-after": "5", "content-type": "application/json" } },
    );
  });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const { CleanProgressWatcher } = await import("@/components/clean-progress");

describe("the clean watcher against the gate's 503 (7806-3)", () => {
  it("control: with no clean active it sends nothing", async () => {
    CleanProgressWatcher();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(state.calls).toBe(0);
  });

  it("a minute of 503s with Retry-After: 5 costs at most one poll per 5 s", async () => {
    store.set(`clean:active@${UID}`, JSON.stringify({ taskId: "task-1", playlistId: "pl-1" }));
    CleanProgressWatcher();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(state.calls).toBeLessThanOrEqual(13);
  });

  it("control: once the gate answers ok, the 1 s poll resumes", async () => {
    store.set(`clean:active@${UID}`, JSON.stringify({ taskId: "task-1", playlistId: "pl-1" }));
    CleanProgressWatcher();
    await vi.advanceTimersByTimeAsync(20_500);
    state.status = 200;
    // The last 503's Retry-After runs out within 5 s; the poll after it answers ok.
    await vi.advanceTimersByTimeAsync(5_000);
    const before = state.calls;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(state.calls - before).toBe(10);
  });
});
