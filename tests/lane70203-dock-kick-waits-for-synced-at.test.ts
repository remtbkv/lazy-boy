// Lane 70203 (finding 70155-1, from lane 70155's client sync audit): Home's dock renders
// PlaylistsSync with dock-loader's placeholder before dockDataAction answers. The placeholder's
// `syncedAt: null` read as "nothing stored", so every Home mount past the 60 s module cooldown
// POSTed /api/playlists/sync as a cold start whatever the store held, and over a store past 2 h
// Home ran watchColdStart and was router.refresh()ed. The placeholder now says "not known yet"
// (`undefined`) and PlaylistsSync waits for the landed stamp; a landed `null` (a truly empty
// store) still gets its one cold-start kick and watcher.
//
// The repo has no DOM test environment: components are called as functions with React's hooks
// stubbed (lane 70155's red test, lane 7943's style), useEffect runs its body once per call, so a
// second call with the landed stamp stands in for the re-render after setData. Real:
// playlists-sync.tsx, dock-loader.tsx, lib/user-storage.ts. Stubbed: fetch (the routes'
// replies), the router, the uid, dockDataAction (never answers), ActionDock.
//
// Lane 70276 (finding 70211-1, from review 70211): running every effect body on every call cannot
// show the effect's dependency array, so `[router, uid]` (dropping `syncedAt`) passed every case
// above. The last describe sets `state.inst`, which makes useEffect deps-aware for its renders:
// one slot per effect, re-run (cleanup first) only when its deps change, as React does. The
// router is one stable object, as Next's is, so only `syncedAt` can change the deps.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type Inst = { slots: { deps?: unknown[]; cleanup?: void | (() => void) }[]; i: number };

const state = vi.hoisted(() => ({
  posts: 0,
  polls: 0,
  refreshes: 0,
  syncReply: { ok: true, skipped: "fresh" } as Record<string, unknown>,
  taskStatus: 404,
  inst: null as null | { slots: { deps?: unknown[]; cleanup?: void | (() => void) }[]; i: number },
  router: null as null | { refresh: () => void },
}));

vi.mock("react", async (orig) => {
  const real = await orig<typeof import("react")>();
  return {
    ...real,
    useEffect: (fn: () => void | (() => void), deps?: unknown[]) => {
      const inst = state.inst;
      if (!inst) {
        fn();
        return;
      }
      const idx = inst.i++;
      const slot = inst.slots[idx];
      const same =
        slot && deps && slot.deps && deps.length === slot.deps.length && deps.every((d, k) => Object.is(d, slot.deps![k]));
      if (same) return;
      if (slot && typeof slot.cleanup === "function") slot.cleanup();
      inst.slots[idx] = { deps, cleanup: fn() };
    },
    useRef: (v: unknown) => ({ current: v }),
    useState: (v: unknown) => [v, () => {}],
  };
});
vi.mock("next/navigation", () => ({ useRouter: () => state.router }));
vi.mock("@/components/user-context", () => ({ useUid: () => "ownerownerow" }));
vi.mock("@/app/(app)/history-actions", () => ({ dockDataAction: () => new Promise(() => {}) }));
vi.mock("@/app/(app)/home/dock", () => ({ ActionDock: () => null }));

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-12-10T15:00:00Z"));
  state.posts = 0;
  state.polls = 0;
  state.refreshes = 0;
  state.syncReply = { ok: true, skipped: "fresh" };
  state.taskStatus = 404;
  state.inst = null;
  state.router = { refresh: () => void state.refreshes++ };
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    if (url === "/api/playlists/sync" && init?.method === "POST") {
      state.posts++;
      return Response.json(state.syncReply);
    }
    if (url.startsWith("/api/tasks/")) {
      state.polls++;
      return state.taskStatus === 200
        ? Response.json({ status: "running", total: 0 })
        : Response.json({ error: "not found" }, { status: state.taskStatus });
    }
    throw new Error(`unexpected fetch ${url}`);
  });
  vi.resetModules();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const minutesAgo = (m: number) => new Date(Date.now() - m * 60_000).toISOString();

// What Home's dock hands PlaylistsSync before dockDataAction answers.
async function homeDockSyncedAt(): Promise<string | null | undefined> {
  const { DockLoader } = await import("@/app/(app)/home/dock-loader");
  const el = DockLoader() as unknown as { props: { syncedAt: string | null | undefined } };
  return el.props.syncedAt;
}

// One Home visit: the dock's first render, then the render after its data lands.
async function homeVisit(landed: string | null, watchMs: number) {
  const placeholder = await homeDockSyncedAt();
  const { PlaylistsSync } = await import("@/components/playlists-sync");
  PlaylistsSync({ syncedAt: placeholder });
  await vi.advanceTimersByTimeAsync(1000);
  const before = state.posts;
  PlaylistsSync({ syncedAt: landed });
  await vi.advanceTimersByTimeAsync(watchMs);
  return { before, ...state };
}

describe("70155-1: Home's dock does not kick the library scan before its data lands", () => {
  it("the dock's first render says the stamp is not known yet", async () => {
    expect(await homeDockSyncedAt()).toBeUndefined();
  });

  it("a Home mount over a library synced 5 min ago sends no scan kick", async () => {
    const r = await homeVisit(minutesAgo(5), 1000);
    console.log(`70155-1 fresh store: POST /api/playlists/sync = ${r.posts} (before data ${r.before}) (want 0)`);
    expect(r.posts).toBe(0);
  });

  it("a Home mount over a library 3 h old kicks once, after the data, and is never router.refresh()ed", async () => {
    state.syncReply = { ok: true, taskId: "task-1" };
    const r = await homeVisit(minutesAgo(180), 10 * 60_000);
    console.log(
      `70155-1 stale store: POSTs = ${r.posts} (before data ${r.before}), router.refresh() = ${r.refreshes}, task polls = ${r.polls} (want 1, 0, 0, 0)`,
    );
    expect(r.before).toBe(0);
    expect(r.posts).toBe(1);
    expect(r.refreshes).toBe(0);
    expect(r.polls).toBe(0);
  });

  it("control: a Home mount over a truly empty store gets its one cold-start kick, watched and refreshed", async () => {
    state.syncReply = { ok: true, taskId: "task-1" };
    const r = await homeVisit(null, 10 * 60_000);
    console.log(`70155-1 empty store: POSTs = ${r.posts}, router.refresh() = ${r.refreshes}, task polls = ${r.polls}`);
    expect(r.posts).toBe(1);
    expect(r.polls).toBeGreaterThan(0);
    expect(r.refreshes).toBeGreaterThan(0);
  });

  it("control: the Playlists page's real stamp, 5 min old, sends nothing", async () => {
    const { PlaylistsSync } = await import("@/components/playlists-sync");
    PlaylistsSync({ syncedAt: minutesAgo(5) });
    await vi.advanceTimersByTimeAsync(1000);
    expect(state.posts).toBe(0);
  });

  it("control: a store 3 h old on the Playlists page kicks once and never refreshes the page", async () => {
    state.syncReply = { ok: true, taskId: "task-1" };
    const { PlaylistsSync } = await import("@/components/playlists-sync");
    PlaylistsSync({ syncedAt: minutesAgo(180) });
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(state.posts).toBe(1);
    expect(state.refreshes).toBe(0);
  });

  it("control: a truly empty store on the Playlists page (null stamp) is watched and refreshed", async () => {
    state.syncReply = { ok: true, taskId: "task-1" };
    const { PlaylistsSync } = await import("@/components/playlists-sync");
    PlaylistsSync({ syncedAt: null });
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(state.posts).toBe(1);
    expect(state.refreshes).toBeGreaterThan(0);
  });
});

// One mounted PlaylistsSync rendered with each props in turn (a re-render, not a remount).
async function renders(...syncedAts: (string | null | undefined)[]) {
  const { PlaylistsSync } = await import("@/components/playlists-sync");
  const inst: Inst = { slots: [], i: 0 };
  const kicks: number[] = [];
  for (const syncedAt of syncedAts) {
    state.inst = inst;
    inst.i = 0;
    PlaylistsSync({ syncedAt });
    state.inst = null;
    await vi.advanceTimersByTimeAsync(500);
    kicks.push(state.posts);
  }
  for (const s of inst.slots) if (typeof s.cleanup === "function") s.cleanup();
  return kicks;
}

describe("70211-1: the dock's kick follows the landed stamp (deps-aware re-render)", () => {
  it("Home's PlaylistsSync re-rendered from undefined to a landed null (empty store) sends its one kick", async () => {
    state.syncReply = { ok: true, taskId: "task-1" };
    const [before, after] = await renders(undefined, null);
    console.log(`70211-1 kicks before data = ${before}, after a landed null = ${after} (want 0 and 1)`);
    expect(before).toBe(0);
    expect(after).toBe(1);
  });

  it("control: a first render that already holds the landed null (the Playlists page) kicks once", async () => {
    state.syncReply = { ok: true, taskId: "task-1" };
    const [kicks] = await renders(null);
    expect(kicks).toBe(1);
  });
});
