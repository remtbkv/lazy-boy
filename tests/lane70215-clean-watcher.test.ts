// Lane 70215, findings 70170-4 and 70170-5 (lane 70170's hand mutants over the clean progress watcher,
// src/components/clean-progress.tsx, and its localStorage glue, src/lib/clean-progress.ts). Each case is
// red on a mutant that survived the rest of the suite: the same-tab nudge, the clear and the per-user
// cross-tab key (70170-4), and the watcher's rules below (70170-5). Before this file only lane7943's 503 backoff test
// drove the watcher; no test held the 404 miss budget (E1, H1), the one-tick-at-a-time guard, the
// toast rules, the clear on done, the same-tab and cross-tab starts, the signed-out clear or a
// network blip. Each case below is a sequence of /api/tasks answers and what the user then sees:
// the "Tidied" toast (how many times) and whether the clean is still marked active.
//
// Same harness as tests/lane7943-clean-watcher-503-backoff.test.ts: the component is called as a
// function with React's hooks stubbed (useEffect runs its body once, as the mounted watcher's effect
// does). Real: clean-progress.tsx, lib/clean-progress.ts, lib/user-storage.ts. Stubbed: fetch (scripted
// task answers), localStorage and sessionStorage (Map-backed), window (an EventTarget, so the
// `clean:active` and `storage` events really dispatch), the uid, the toast.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { copy } from "./copy-text";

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
    m,
    get length() {
      return m.size;
    },
    key: (i: number) => [...m.keys()][i] ?? null,
    getItem: (k: string) => m.get(k) ?? null,
    setItem: (k: string, v: string) => void m.set(k, String(v)),
    removeItem: (k: string) => void m.delete(k),
  };
}

type Answer = "running" | "404" | "503" | "signedOut" | "blip" | { done: boolean; changed?: boolean; slowMs?: number };
let script: Answer[] = [];
let local: ReturnType<typeof mapStorage>;
let win: EventTarget;

function respond(a: Answer): Promise<Response> {
  const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
  if (a === "blip") return Promise.reject(new TypeError("Failed to fetch"));
  if (a === "404") return Promise.resolve(json({ error: "not found" }, 404));
  if (a === "503") return Promise.resolve(json({ error: "unavailable" }, 503, { "retry-after": "5" }));
  if (a === "signedOut") return Promise.resolve(json({ error: "signed out" }, 401, { "x-lb-signed-out": "1" }));
  if (a === "running") return Promise.resolve(json({ status: "running" }));
  const body = { status: "done", result: { changed: !!a.changed, name: "Cleaned: Road", added: 1, removed: 0 } };
  return new Promise((r) => setTimeout(() => r(json(body)), a.slowMs ?? 0));
}

beforeEach(() => {
  vi.useFakeTimers();
  state.calls = 0;
  state.success = [];
  state.error = [];
  script = [];
  local = mapStorage();
  win = new EventTarget();
  vi.stubGlobal("localStorage", local);
  vi.stubGlobal("sessionStorage", mapStorage());
  vi.stubGlobal("window", win);
  vi.stubGlobal("fetch", async () => {
    const a = script.length > 1 ? script.shift()! : script[0] ?? "running";
    state.calls++;
    return respond(a);
  });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const { CleanProgressWatcher } = await import("@/components/clean-progress");
const { writeCleanActive } = await import("@/lib/clean-progress");

const activate = () => local.setItem(KEY, JSON.stringify({ taskId: "task-1", playlistId: "pl-1" }));
const done = (changed = true, slowMs = 0): Answer => ({ done: true, changed, slowMs });

describe("the clean watcher: what the user is told and when it lets go", () => {
  it("a changed reconcile toasts once and clears the active clean", async () => {
    activate();
    script = ["running", done()];
    CleanProgressWatcher();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(state.success).toEqual([copy("SH18", { name: "Cleaned: Road", added: 1, removed: 0 })]);
    expect(local.getItem(KEY)).toBeNull();
    expect(state.calls).toBe(2);
  });

  it("an unchanged reconcile says nothing and still clears", async () => {
    activate();
    script = [done(false)];
    CleanProgressWatcher();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(state.success).toEqual([]);
    expect(local.getItem(KEY)).toBeNull();
  });

  it("one 404 (another instance answered) does not drop the clean: the toast still comes (E1)", async () => {
    activate();
    script = ["404", "running", done()];
    CleanProgressWatcher();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(state.success).toHaveLength(1);
  });

  it("only three 404s in a row clear it: misses between good answers start over", async () => {
    activate();
    script = ["404", "404", "running", "404", "running", done()];
    CleanProgressWatcher();
    await vi.advanceTimersByTimeAsync(15_000);
    expect(state.success).toHaveLength(1);
  });

  it("a clean whose task was swept leaves the next clean a fresh miss budget (H1)", async () => {
    activate();
    script = ["404", "404", "404", "running"];
    CleanProgressWatcher();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(local.getItem(KEY)).toBeNull(); // the first clean was given up on
    const firstCalls = state.calls;
    expect(firstCalls).toBe(3);
    script = ["404", "running", done()];
    writeCleanActive(UID, { taskId: "task-2", playlistId: "pl-1" });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(state.success).toHaveLength(1);
  });

  it("a reply slower than the 1 s tick does not let a second poll toast the same result", async () => {
    activate();
    script = [done(true, 2_500)];
    CleanProgressWatcher();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(state.success).toHaveLength(1);
  });

  it("a network blip keeps polling, and the result still arrives", async () => {
    activate();
    script = ["blip", done()];
    CleanProgressWatcher();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(state.success).toHaveLength(1);
  });

  it("a clean started in this tab after mount is polled at once (the clean:active nudge)", async () => {
    script = ["running"];
    CleanProgressWatcher();
    await vi.advanceTimersByTimeAsync(3_000);
    expect(state.calls).toBe(0); // control: nothing active, nothing polled
    writeCleanActive(UID, { taskId: "task-1", playlistId: "pl-1" });
    await vi.advanceTimersByTimeAsync(500);
    expect(state.calls).toBe(1);
  });

  it("a clean started in another tab is picked up from its storage event", async () => {
    script = ["running"];
    CleanProgressWatcher();
    await vi.advanceTimersByTimeAsync(2_000);
    // The other tab's writeCleanActive wrote this user's key; the browser fires `storage` here.
    activate();
    win.dispatchEvent(Object.assign(new Event("storage"), { key: KEY }));
    await vi.advanceTimersByTimeAsync(500);
    expect(state.calls).toBe(1);
  });

  it("the gate's signed-out 401 clears this browser's clean and the polling stops", async () => {
    activate();
    script = ["signedOut"];
    CleanProgressWatcher();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(local.getItem(KEY)).toBeNull();
    expect(state.calls).toBe(1);
  });
});
