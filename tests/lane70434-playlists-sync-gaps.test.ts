// Lane 70434 (hand mutants over src/components/playlists-sync.tsx at 4ed4f1c): the behaviors no
// test held. Each case names the mutant it kills (REPORT.md, lane folder): the 60 s cooldown and
// the in-flight guard around the kick, the guard's release, the watcher's blind-refresh cap and
// its reset on a good poll, the fill refresh, the done refresh, the stop on an errored task, the
// one-watcher guard and its release, the polled task id, and the signed-out clear on both fetches.
//
// Harness as lane 70203's: no DOM, PlaylistsSync called as a function with React's useEffect
// running its body once per call (one call = one mount). Real: playlists-sync.tsx. Stubbed: fetch
// (the sync route's reply and a scripted task poll), the router, the uid; clearIfSignedOut is the
// real one wrapped to record its calls.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type Poll = { status: number; body?: Record<string, unknown> };

const state = vi.hoisted(() => ({
  posts: 0,
  polls: [] as string[],
  refreshAt: [] as number[],
  syncReply: { ok: true, skipped: "fresh" } as Record<string, unknown>,
  syncStatus: 200,
  syncHeaders: {} as Record<string, string>,
  syncDelayMs: 0,
  pollScript: [] as Poll[],
  pollTail: { status: 404 } as Poll,
  pollHeaders: {} as Record<string, string>,
  cleared: [] as { status: number; uid: string }[],
}));

vi.mock("react", async (orig) => {
  const real = await orig<typeof import("react")>();
  // useRef: PlaylistsSync holds onRefresh in a ref (lane 71792, 71787-2).
  return { ...real, useEffect: (fn: () => void) => void fn(), useRef: <T>(v: T) => ({ current: v }) };
});
vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: () => void state.refreshAt.push(state.polls.length) }),
}));
vi.mock("@/components/user-context", () => ({ useUid: () => "ownerownerow" }));
vi.mock("@/lib/user-storage", async (orig) => {
  const real = await orig<typeof import("@/lib/user-storage")>();
  return {
    ...real,
    clearIfSignedOut: (res: Response, uid: string) => {
      if (real.isSignedOutResponse(res)) state.cleared.push({ status: res.status, uid });
      return real.clearIfSignedOut(res, uid);
    },
  };
});

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-12-11T15:00:00Z"));
  state.posts = 0;
  state.polls = [];
  state.refreshAt = [];
  state.syncReply = { ok: true, skipped: "fresh" };
  state.syncStatus = 200;
  state.syncHeaders = {};
  state.syncDelayMs = 0;
  state.pollScript = [];
  state.pollTail = { status: 404 };
  state.pollHeaders = {};
  state.cleared = [];
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    if (url === "/api/playlists/sync" && init?.method === "POST") {
      state.posts++;
      if (state.syncDelayMs) await new Promise((r) => setTimeout(r, state.syncDelayMs));
      return Response.json(state.syncReply, { status: state.syncStatus, headers: state.syncHeaders });
    }
    if (url.startsWith("/api/tasks/")) {
      state.polls.push(url);
      const p = state.pollScript.shift() ?? state.pollTail;
      return p.status === 200
        ? Response.json(p.body)
        : Response.json({ error: "not found" }, { status: p.status, headers: state.pollHeaders });
    }
    throw new Error(`unexpected fetch ${url}`);
  });
  vi.resetModules();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const hoursAgo = (h: number) => new Date(Date.now() - h * 3_600_000).toISOString();
const running = (total: number): Poll => ({ status: 200, body: { status: "running", total } });
const done = (total: number): Poll => ({ status: 200, body: { status: "done", total } });

async function mount(syncedAt: string | null) {
  const { PlaylistsSync } = await import("@/components/playlists-sync");
  PlaylistsSync({ syncedAt });
}

describe("the kick fires once per stale store per minute", () => {
  it("a remount 30 s after a stale kick sends nothing (60 s cooldown; P02, P17)", async () => {
    await mount(hoursAgo(3));
    await vi.advanceTimersByTimeAsync(30_000);
    await mount(hoursAgo(3));
    await vi.advanceTimersByTimeAsync(1000);
    console.log(`[70434 P02/P17] POSTs for two mounts 30 s apart = ${state.posts} (want 1)`);
    expect(state.posts).toBe(1);
  });

  it("a remount 61 s after a stale kick that answered kicks again (in-flight guard released; P20)", async () => {
    // A started scan, not a skip: whether a skip should back off longer is open item 70155-2.
    state.syncReply = { ok: true, taskId: "task-1" };
    await mount(hoursAgo(3));
    await vi.advanceTimersByTimeAsync(61_000);
    await mount(hoursAgo(3));
    await vi.advanceTimersByTimeAsync(1000);
    console.log(`[70434 P20] POSTs for two mounts 61 s apart = ${state.posts} (want 2)`);
    expect(state.posts).toBe(2);
  });

  it("a remount past the cooldown while the first kick is still unanswered sends nothing (P15)", async () => {
    state.syncDelayMs = 90_000; // a store retry ladder can hold the route past the 60 s cooldown
    await mount(hoursAgo(3));
    await vi.advanceTimersByTimeAsync(61_000);
    await mount(hoursAgo(3));
    await vi.advanceTimersByTimeAsync(1000);
    console.log(`[70434 P15] POSTs while the first is in flight 61 s = ${state.posts} (want 1)`);
    expect(state.posts).toBe(1);
  });
});

describe("the cold-start watcher", () => {
  beforeEach(() => {
    state.syncReply = { ok: true, taskId: "task-1" };
  });

  it("polls the task id the kick returned (P19)", async () => {
    state.pollScript = [running(0), done(3)];
    await mount(null);
    await vi.advanceTimersByTimeAsync(10_000);
    console.log(`[70434 P19] polled ${JSON.stringify(state.polls)} (want /api/tasks/task-1 twice)`);
    expect(state.polls).toEqual(["/api/tasks/task-1", "/api/tasks/task-1"]);
  });

  it("refreshes once when the playlist list lands and once at done, not on every poll (P08, P09, P10)", async () => {
    state.pollScript = [running(0), running(0), running(12), running(12), running(12), done(12)];
    await mount(null);
    await vi.advanceTimersByTimeAsync(60_000);
    console.log(`[70434 P08/P09/P10] refreshes after polls ${JSON.stringify(state.refreshAt)} (want [3,6]), polls = ${state.polls.length}`);
    expect(state.polls).toHaveLength(6);
    expect(state.refreshAt).toEqual([3, 6]);
  });

  it("stops on an errored task (P11)", async () => {
    state.pollScript = [running(0), { status: 200, body: { status: "error", total: 0 } }];
    state.pollTail = running(0);
    await mount(null);
    await vi.advanceTimersByTimeAsync(11 * 60_000);
    console.log(`[70434 P11] polls over 11 min after an errored task = ${state.polls.length} (want 2)`);
    expect(state.polls).toHaveLength(2);
    expect(state.refreshAt).toEqual([]);
  });

  it("a task that never answers gets 6 blind refreshes, 10 s apart, then the watch ends (P05)", async () => {
    await mount(null);
    await vi.advanceTimersByTimeAsync(11 * 60_000);
    console.log(`[70434 P05] dead task over 11 min: refreshes = ${state.refreshAt.length}, polls = ${state.polls.length} (want 6 and 7)`);
    expect(state.refreshAt).toHaveLength(6);
    expect(state.polls).toHaveLength(7);
  });

  it("a good poll restores the blind budget, so a flaky task is watched to its done (P07)", async () => {
    const miss: Poll = { status: 404 };
    state.pollScript = [miss, miss, miss, miss, running(0), miss, miss, miss, miss, done(5)];
    await mount(null);
    await vi.advanceTimersByTimeAsync(11 * 60_000);
    console.log(`[70434 P07] flaky task: polls = ${state.polls.length}, refreshes = ${state.refreshAt.length}, last refresh after poll ${state.refreshAt.at(-1)} (want 10, 9, 10)`);
    expect(state.polls).toHaveLength(10);
    expect(state.refreshAt.at(-1)).toBe(10);
  });

  it("a second cold-start kick while one watcher runs does not start a second watcher (P03)", async () => {
    state.pollTail = running(0);
    await mount(null);
    await vi.advanceTimersByTimeAsync(61_000);
    state.syncReply = { ok: true, taskId: "task-2" };
    await mount(null);
    await vi.advanceTimersByTimeAsync(20_000);
    const second = state.polls.filter((u) => u === "/api/tasks/task-2").length;
    console.log(`[70434 P03] POSTs = ${state.posts}, polls of task-2 = ${second} (want 2 and 0)`);
    expect(state.posts).toBe(2);
    expect(second).toBe(0);
  });

  it("after an errored scan leaves the store empty, the next cold start is watched again (P12)", async () => {
    state.pollScript = [{ status: 200, body: { status: "error", total: 0 } }];
    state.pollTail = done(4);
    await mount(null);
    await vi.advanceTimersByTimeAsync(61_000);
    state.syncReply = { ok: true, taskId: "task-2" };
    await mount(null);
    await vi.advanceTimersByTimeAsync(10_000);
    const second = state.polls.filter((u) => u === "/api/tasks/task-2").length;
    console.log(`[70434 P12] POSTs = ${state.posts}, polls of task-2 = ${second}, refreshes = ${state.refreshAt.length} (want 2, >0, >0)`);
    expect(state.posts).toBe(2);
    expect(second).toBeGreaterThan(0);
    expect(state.refreshAt.length).toBeGreaterThan(0);
  });
});

describe("a signed-out 401 clears this browser's user data", () => {
  it("on the kick's reply (P21)", async () => {
    state.syncStatus = 401;
    state.syncReply = { error: "signed out" };
    state.syncHeaders = { "x-lb-signed-out": "1" };
    await mount(hoursAgo(3));
    await vi.advanceTimersByTimeAsync(1000);
    console.log(`[70434 P21] cleared on the kick's signed-out 401: ${JSON.stringify(state.cleared)}`);
    expect(state.cleared).toEqual([{ status: 401, uid: "ownerownerow" }]);
  });

  it("on a task poll's reply (P22)", async () => {
    state.syncReply = { ok: true, taskId: "task-1" };
    state.pollTail = { status: 401 };
    state.pollHeaders = { "x-lb-signed-out": "1" };
    await mount(null);
    await vi.advanceTimersByTimeAsync(1000);
    console.log(`[70434 P22] cleared on a poll's signed-out 401: ${JSON.stringify(state.cleared)}`);
    expect(state.cleared[0]).toEqual({ status: 401, uid: "ownerownerow" });
  });

  it("control: a 401 without the signed-out marker clears nothing", async () => {
    state.syncStatus = 401;
    state.syncReply = { error: "x" };
    await mount(hoursAgo(3));
    await vi.advanceTimersByTimeAsync(1000);
    expect(state.cleared).toEqual([]);
  });
});
