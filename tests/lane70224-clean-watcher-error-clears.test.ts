// Lane 70224 (review of lane 70215, findings 70170-4/-5). CleanProgressWatcher's error branch
// (src/components/clean-progress.tsx, `} else if (task.status === "error") {`) toasts "Couldn't finish
// tidying ..." and then `clearCleanActive(uid);`. tests/lane70215-clean-watcher.test.ts and lane7943
// never answer an error task, so dropping that clear passes both: the failed clean stays marked
// active in localStorage, and every reload within the registry's 10-minute window polls the same
// error task and shows the error toast again.
//
// Same harness as lane70215 and lane7943 (hooks stubbed, the component called as a function).
// Green at main; red on the mutant that drops the error branch's clear. Control: a done task still
// clears (the done branch's own clear).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const UID = "ownerownerow";
const KEY = `clean:active@${UID}`;
const state = vi.hoisted(() => ({ calls: 0, success: [] as string[], error: [] as string[] }));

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
vi.mock("@/lib/toast", () => ({
  toast: {
    success: (m: string) => void state.success.push(m),
    error: (m: string) => void state.error.push(m),
  },
}));

function mapStorage() {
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

let body: unknown;
let local: ReturnType<typeof mapStorage>;

beforeEach(() => {
  vi.useFakeTimers();
  state.calls = 0;
  state.success = [];
  state.error = [];
  local = mapStorage();
  vi.stubGlobal("localStorage", local);
  vi.stubGlobal("sessionStorage", mapStorage());
  vi.stubGlobal("window", new EventTarget());
  vi.stubGlobal("fetch", async () => {
    state.calls++;
    return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const { CleanProgressWatcher } = await import("@/components/clean-progress");
const activate = () => local.setItem(KEY, JSON.stringify({ taskId: "task-1", playlistId: "pl-1" }));

describe("the clean watcher on a failed reconcile", () => {
  it("toasts the error once, clears the active clean, and a reload shows nothing again", async () => {
    activate();
    body = { status: "error", error: "Spotify said no" };
    CleanProgressWatcher();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(state.error).toHaveLength(1);
    // The task's error is not shown (Rem's call 3, Dec 23, 2026).
    expect(state.error[0]).toContain("Couldn't finish tidying the cleaned playlist after refresh — check it");
    expect(state.error[0]).not.toContain("Spotify said no");
    expect(local.getItem(KEY)).toBeNull();
    CleanProgressWatcher(); // the page reloads while the registry still holds the error task
    await vi.advanceTimersByTimeAsync(5_000);
    expect(state.error).toHaveLength(1);
  });

  it("control: a done reconcile clears the active clean", async () => {
    activate();
    body = { status: "done", result: { changed: false, name: "Cleaned: Road", added: 0, removed: 0 } };
    CleanProgressWatcher();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(local.getItem(KEY)).toBeNull();
    expect(state.error).toEqual([]);
  });
});
