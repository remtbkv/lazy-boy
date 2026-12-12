// Lane 70411: SyncOnLoad (src/components/sync-on-load.tsx) behaviors no test pinned, each found
// by a hand mutant that passed every test that names the file:
// - a hidden tab makes no POST on its timer ("every 2 minutes while the tab is visible", :33);
// - a return to a tab hidden for 10 minutes POSTs at once ("again whenever the tab regains
//   focus", :40-41), through the document's visibilitychange event;
// - a uid change stops the previous user's loop and starts one for the new user (:25-26), and a
//   remount after it reuses the new loop (:46 `tab !== mine`);
// - a signed-out 401 from /api/sync clears this browser's data for the page's user (:30).
// Lane 70548 (review 70508's findings): the reply's intervalMs reaches SyncLoop (:31, 70508-1),
// and the loop's request is a POST, the only method the route exports (:29, 70508-2).
//
// Same harness as tests/lane70205-sync-on-load-one-loop-and-tz-write.test.ts: the component
// called as a function with useEffect stubbed (cleanups kept so a test can unmount), fetch, the
// document, localStorage, sessionStorage and indexedDB stubbed. The real SyncLoop and the real
// clearIfSignedOut run.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  uid: "aaaaaaaaaaaa",
  posts: 0,
  postsAt: [] as number[],
  methods: [] as (string | undefined)[],
  intervalMs: 120_000,
  t0: 0,
  reply: "ok" as "ok" | "signed-out",
  visibility: "visible",
  listeners: [] as { type: string; fn: () => void }[],
  cleanups: [] as (() => void)[],
  deleted: [] as string[],
  local: new Map<string, string>(),
}));

vi.mock("react", async (orig) => {
  const real = await orig<typeof import("react")>();
  return {
    ...real,
    useEffect: (fn: () => void | (() => void)) => {
      const cleanup = fn();
      if (typeof cleanup === "function") state.cleanups.push(cleanup);
    },
  };
});
vi.mock("@/components/user-context", () => ({ useUid: () => state.uid }));

const A = "aaaaaaaaaaaa";
const B = "bbbbbbbbbbbb";

// Tab switches fire only the document's visibilitychange listeners, as a browser does.
const toggle = (v: "visible" | "hidden") => {
  state.visibility = v;
  for (const l of [...state.listeners]) if (l.type === "visibilitychange") l.fn();
};

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-12-11T15:00:00Z"));
  state.uid = A;
  state.posts = 0;
  state.postsAt = [];
  state.methods = [];
  state.intervalMs = 120_000;
  state.t0 = Date.now();
  state.reply = "ok";
  state.visibility = "visible";
  state.listeners = [];
  state.cleanups = [];
  state.deleted = [];
  state.local = new Map();
  vi.stubGlobal("document", {
    get visibilityState() {
      return state.visibility;
    },
    addEventListener: (type: string, fn: () => void) => void state.listeners.push({ type, fn }),
    removeEventListener: (type: string, fn: () => void) => {
      state.listeners = state.listeners.filter((l) => !(l.type === type && l.fn === fn));
    },
  });
  const storage = (m: () => Map<string, string>) => ({
    get length() {
      return m().size;
    },
    key: (i: number) => [...m().keys()][i] ?? null,
    removeItem: (k: string) => void m().delete(k),
  });
  vi.stubGlobal("localStorage", storage(() => state.local));
  vi.stubGlobal("sessionStorage", storage(() => new Map()));
  vi.stubGlobal("indexedDB", { deleteDatabase: (n: string) => void state.deleted.push(n) });
  vi.stubGlobal("fetch", async (url: string, init?: { method?: string }) => {
    if (url !== "/api/sync") throw new Error(`unexpected fetch ${url}`);
    state.posts++;
    state.postsAt.push(Date.now() - state.t0);
    state.methods.push(init?.method);
    if (state.reply === "signed-out") {
      return new Response("{}", { status: 401, headers: { "x-lb-signed-out": "1" } });
    }
    return Response.json({ ok: true, skipped: true, intervalMs: state.intervalMs });
  });
  vi.resetModules();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("70411: SyncOnLoad's visibility, tab-return, uid-change and sign-out paths", () => {
  it("a hidden tab makes no POST on its 2-minute timer, and the return to it catches up", async () => {
    const { SyncOnLoad } = await import("@/components/sync-on-load");
    SyncOnLoad();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(state.posts).toBe(1);
    toggle("hidden");
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    console.log(`70411 hidden: POSTs over 10 min hidden = ${state.posts - 1} (want 0)`);
    expect(state.posts).toBe(1);
    toggle("visible");
    await vi.advanceTimersByTimeAsync(1000);
    expect(state.posts).toBe(2);
  });

  // How soon a return may POST again is 70155-7's open question (a client floor); this case
  // pins only which event the return listens on.
  it("the tab-return trigger listens on the document's visibilitychange", async () => {
    const { SyncOnLoad } = await import("@/components/sync-on-load");
    SyncOnLoad();
    await vi.advanceTimersByTimeAsync(1000);
    console.log(`70411 listeners: ${JSON.stringify(state.listeners.map((l) => l.type))} (want ["visibilitychange"])`);
    expect(state.listeners.map((l) => l.type)).toEqual(["visibilitychange"]);
  });

  it("a uid change starts the new user's loop at once and stops the old one", async () => {
    const { SyncOnLoad } = await import("@/components/sync-on-load");
    SyncOnLoad();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(state.posts).toBe(1);
    // React on a changed dependency: the old effect's cleanup, then the effect with the new uid.
    state.cleanups.pop()?.();
    state.uid = B;
    SyncOnLoad();
    await vi.advanceTimersByTimeAsync(1000);
    console.log(`70411 uid change: POSTs right after the change = ${state.posts} (want 2)`);
    expect(state.posts).toBe(2);
    // One loop left: one POST per 2 minutes, counted from the new user's start.
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    console.log(`70411 uid change: POSTs over the next 10 min = ${state.posts - 2} (want 5)`);
    expect(state.posts).toBe(7);
    expect(state.listeners).toHaveLength(1);
  });

  it("a remount 30 s after a uid change reuses the new user's loop", async () => {
    const { SyncOnLoad } = await import("@/components/sync-on-load");
    SyncOnLoad();
    await vi.advanceTimersByTimeAsync(30_000);
    state.cleanups.pop()?.();
    state.uid = B;
    SyncOnLoad();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(state.posts).toBe(2);
    state.cleanups.pop()?.();
    SyncOnLoad();
    await vi.advanceTimersByTimeAsync(1000);
    console.log(`70411 remount after uid change: POSTs = ${state.posts} (want 2)`);
    expect(state.posts).toBe(2);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(state.posts).toBe(7);
  });

  it("a signed-out 401 from /api/sync clears this browser's data for the page's user", async () => {
    state.reply = "signed-out";
    state.local.set(`lb-nowplaying@${A}`, "{}");
    state.local.set("lb-perf", "1"); // device-level, stays
    const { SyncOnLoad } = await import("@/components/sync-on-load");
    SyncOnLoad();
    await vi.advanceTimersByTimeAsync(1000);
    expect(state.posts).toBe(1);
    console.log(`70411 signed out: localStorage keys left = ${[...state.local.keys()]}, deleted DBs = ${state.deleted}`);
    expect([...state.local.keys()]).toEqual(["lb-perf"]);
    expect(state.deleted).toContain(`lb-search@${A}`);
  });

  it("control: an ordinary 200 clears nothing", async () => {
    state.local.set(`lb-nowplaying@${A}`, "{}");
    const { SyncOnLoad } = await import("@/components/sync-on-load");
    SyncOnLoad();
    await vi.advanceTimersByTimeAsync(1000);
    expect(state.posts).toBe(1);
    expect([...state.local.keys()]).toEqual([`lb-nowplaying@${A}`]);
    expect(state.deleted).toEqual([]);
  });
});

describe("70508: the request SyncOnLoad sends and the interval its reply sets", () => {
  it("70508-2: the loop's request is a POST (the route exports only POST)", async () => {
    const { SyncOnLoad } = await import("@/components/sync-on-load");
    SyncOnLoad();
    await vi.advanceTimersByTimeAsync(1000);
    console.log(`70508-2 methods: ${state.methods} (want POST)`);
    expect(state.methods).toEqual(["POST"]);
  });

  it("70508-1: a reply carrying economy's 5-minute interval moves the next POST to 5 minutes", async () => {
    state.intervalMs = 300_000;
    const { SyncOnLoad } = await import("@/components/sync-on-load");
    SyncOnLoad();
    await vi.advanceTimersByTimeAsync(11 * 60_000);
    console.log(`70508-1 POSTs at ms: ${state.postsAt} (want 0,300000,600000)`);
    expect(state.postsAt).toEqual([0, 300_000, 600_000]);
  });

  it("70508-1 control: the normal 2-minute reply keeps 2 minutes", async () => {
    const { SyncOnLoad } = await import("@/components/sync-on-load");
    SyncOnLoad();
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(state.postsAt).toEqual([0, 120_000, 240_000]);
  });
});
