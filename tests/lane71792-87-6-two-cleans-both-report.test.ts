// Lane 71792, finding 71787-6: a second Clean started while the first was still tidying replaced
// the first one's stored task (lib/clean-progress.ts kept one {taskId, playlistId}), so the
// watcher stopped polling the first: its "Tidied …" toast, or its "Couldn't finish tidying …"
// failure, never showed. The server's lock is per playlist, so two cleans of two playlists can
// run at once. Now the store is a list and the watcher polls each entry.
//
// The REAL CleanProgressWatcher and lib/clean-progress.ts. No DOM: the component is called as a
// function with React's useState/useRef/useEffect stubbed by slots (the approach of main's
// tests/lane70405-harness.ts); its one effect runs once, as on mount. Stubbed: fetch (one script
// per task id), the toast, localStorage, window's events.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const H = vi.hoisted(() => ({ slots: [] as { v: unknown; deps?: unknown[] }[], i: 0, effects: [] as (() => void | (() => void))[] }));
vi.mock("react", async (orig) => {
  const real = await orig<typeof import("react")>();
  return {
    ...real,
    useState: (init: unknown) => {
      const k = H.i++;
      H.slots[k] ??= { v: typeof init === "function" ? (init as () => unknown)() : init };
      const s = H.slots[k];
      return [s.v, (u: unknown) => void (s.v = typeof u === "function" ? (u as (p: unknown) => unknown)(s.v) : u)];
    },
    useRef: (init: unknown) => {
      const k = H.i++;
      H.slots[k] ??= { v: { current: init } };
      return H.slots[k].v;
    },
    useEffect: (fn: () => void | (() => void), deps?: unknown[]) => {
      const k = H.i++;
      const s = H.slots[k];
      if (s && deps && s.deps && deps.every((d, j) => Object.is(d, s.deps![j]))) return;
      H.slots[k] = { v: null, deps };
      H.effects.push(fn);
    },
    // Land 71758: converge's watcher sets its pill's transform origin in a layout effect (the dock's motion).
    useLayoutEffect: () => void H.i++,
  };
});
const toasts = vi.hoisted(() => [] as string[]);
vi.mock("@/lib/toast", () => ({
  toast: { success: (m: string) => void toasts.push(`ok: ${m}`), error: (m: string) => void toasts.push(`err: ${m}`) },
}));
vi.mock("@/components/user-context", () => ({ useUid: () => "aaaaaaaaaaaa" }));

const { CleanProgressWatcher } = await import("@/components/clean-progress");
const { writeCleanActive, readCleanActives, cleanActiveKey } = await import("@/lib/clean-progress");

const UID = "aaaaaaaaaaaa";
type Answer = { status: number; body?: unknown };
let script: Record<string, Answer[]>;
let cleanups: (() => void)[];

const running: Answer = { status: 200, body: { status: "running" } };
const done = (name: string): Answer => ({ status: 200, body: { status: "done", result: { changed: true, name, added: 1, removed: 2 } } });
const failed: Answer = { status: 200, body: { status: "error", error: "boom" } };

const render = () => {
  H.i = 0;
  (CleanProgressWatcher as () => unknown)();
  for (const fn of H.effects.splice(0)) {
    const c = fn();
    if (typeof c === "function") cleanups.push(c);
  }
};
const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout"] });
  H.slots = [];
  H.effects = [];
  toasts.length = 0;
  cleanups = [];
  script = {};
  const m = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (k: string) => m.get(k) ?? null,
    setItem: (k: string, v: string) => void m.set(k, v),
    removeItem: (k: string) => void m.delete(k),
  });
  vi.stubGlobal("sessionStorage", { getItem: () => null, setItem: () => {}, removeItem: () => {} });
  vi.stubGlobal("window", new EventTarget());
  vi.stubGlobal("CustomEvent", class extends Event {});
  vi.stubGlobal("fetch", async (url: string) => {
    const id = url.replace("/api/tasks/", "");
    const q = script[id] ?? [];
    const a = q.length > 1 ? q.shift()! : (q[0] ?? { status: 404 });
    return a.body === undefined ? new Response(null, { status: a.status }) : Response.json(a.body, { status: a.status });
  });
});
afterEach(() => {
  for (const c of cleanups) c();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("71787-6: two cleans at once both report", () => {
  it("the first clean's failure still shows after a second clean starts", async () => {
    script["task-a"] = [running, running, failed];
    script["task-b"] = [running, done("B")];
    render();
    writeCleanActive(UID, { taskId: "task-a", playlistId: "pa" });
    await pass(1_100);
    writeCleanActive(UID, { taskId: "task-b", playlistId: "pb" });
    await pass(5_000);
    expect(toasts).toContain("ok: Tidied \"B\" after refresh — added 1, removed 2");
    expect(toasts).toContain("err: Couldn't finish tidying the cleaned playlist after refresh (boom) — check it and its backup.");
    expect(readCleanActives(UID)).toEqual([]);
    expect(localStorage.getItem(cleanActiveKey(UID))).toBeNull();
  });

  it("the first clean's result still shows when the second finishes first", async () => {
    script["task-a"] = [running, running, running, done("A")];
    script["task-b"] = [done("B")];
    render();
    writeCleanActive(UID, { taskId: "task-a", playlistId: "pa" });
    writeCleanActive(UID, { taskId: "task-b", playlistId: "pb" });
    await pass(6_000);
    expect(toasts).toEqual(['ok: Tidied "B" after refresh — added 1, removed 2', 'ok: Tidied "A" after refresh — added 1, removed 2']);
  });

  it("three misses clear only the task that missed", async () => {
    script["task-a"] = [{ status: 404 }];
    script["task-b"] = [running];
    render();
    writeCleanActive(UID, { taskId: "task-a", playlistId: "pa" });
    writeCleanActive(UID, { taskId: "task-b", playlistId: "pb" });
    await pass(4_000);
    expect(readCleanActives(UID).map((a) => a.taskId)).toEqual(["task-b"]);
  });

  it("an older build's single stored object is still polled", async () => {
    localStorage.setItem(cleanActiveKey(UID), JSON.stringify({ taskId: "task-a", playlistId: "pa" }));
    script["task-a"] = [done("A")];
    render();
    await pass(2_000);
    expect(toasts).toEqual(['ok: Tidied "A" after refresh — added 1, removed 2']);
    expect(localStorage.getItem(cleanActiveKey(UID))).toBeNull();
  });
});
