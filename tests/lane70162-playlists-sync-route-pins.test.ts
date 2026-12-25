// Lane 70162 (hand mutants over src/app/api/): /api/playlists/sync kicks the library scan as a
// background task and answers its id at once. Two promises in src/app/api/playlists/sync/route.ts
// no test held: the invocation is kept alive until the detached scan finishes, `after(taskDone(id))`,
// "without this, Vercel may freeze the function the moment the response returns, mid-scan
// (audit 2026-08-19, T2.10)" (:17-19); and a scan refused as "unauthorized" answers 401, not 500 (:23).
// Red on mutants M68 (the after() dropped) and M67 (every failure 500). startLibrarySync is stubbed.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { pagePost } from "./page-user";

const state = vi.hoisted(() => ({
  after: [] as unknown[],
  start: (async () => ({ taskId: "task-1" })) as () => Promise<{ taskId?: string; skipped?: string }>,
  done: new Map<string, Promise<void>>(),
}));

vi.mock("@/lib/auth", () => ({
  auth: async () => ({ user: {}, uid: "aaaaaaaaaaaa", admin: true }),
}));
vi.mock("next/server", () => ({
  after: (task: unknown) => {
    state.after.push(task);
  },
}));
vi.mock("@/lib/playlists-sync", () => ({ startLibrarySync: () => state.start() }));
vi.mock("@/lib/tasks/registry", () => ({
  taskDone: (id: string) => {
    const p = state.done.get(id) ?? new Promise<void>(() => {});
    state.done.set(id, p);
    return p;
  },
}));

const { POST } = await import("@/app/api/playlists/sync/route");

describe("/api/playlists/sync (lane 70162)", () => {
  beforeEach(() => {
    state.after = [];
    state.done.clear();
    state.start = async () => ({ taskId: "task-1" });
  });

  it("M68: a started scan answers its id and keeps the invocation alive on that task", async () => {
    const res = await POST(pagePost("/api/playlists/sync", "aaaaaaaaaaaa"));
    expect(await res.json()).toEqual({ ok: true, taskId: "task-1" });
    expect(state.after).toHaveLength(1);
    // 70309-2: after() gets the task's own promise, so `after(undefined as never)` goes red.
    // Lane 71726: handed as a callback returning it, so the scan's own after() writes land too
    // (tests/lane71726-task-telemetry-waituntil.test.ts).
    expect(typeof state.after[0]).toBe("function");
    const held = (state.after[0] as () => Promise<void>)();
    expect(state.done.has("task-1")).toBe(true);
    expect(held).toBe(state.done.get("task-1"));
  });

  it("control: a skipped scan keeps nothing alive", async () => {
    state.start = async () => ({ skipped: "fresh" });
    expect(await (await POST(pagePost("/api/playlists/sync", "aaaaaaaaaaaa"))).json()).toEqual({ ok: true, skipped: "fresh" });
    expect(state.after).toEqual([]);
  });

  it("M67: a scan refused as unauthorized answers 401; any other failure 500", async () => {
    state.start = async () => {
      throw new Error("unauthorized");
    };
    expect((await POST(pagePost("/api/playlists/sync", "aaaaaaaaaaaa"))).status).toBe(401);
    state.start = async () => {
      throw new Error("store down");
    };
    expect((await POST(pagePost("/api/playlists/sync", "aaaaaaaaaaaa"))).status).toBe(500);
  });
});
