// Lane 71256 (hand mutant R9): runTask wires `work`'s progress callback into the task
// (src/lib/tasks/registry.ts:76-78, :100-101 `updateTask(task.id, { processed, total })`), and
// syncLibrary reports `onProgress?.(0, total)` once the playlist list is stored
// (src/lib/sync/library.ts:48). The cold-start watcher fills the empty grid on `task.total > 0`
// (src/components/playlists-sync.tsx:55-59: "`total` is only set once the playlist list has been
// stored ... the moment the empty grid can fill, long before the scan ends"). No test reads a
// running task's processed/total, so the two swapped passes every file that imports the registry.
//
// Real chain: registry.ts only.
// Finding 71256-2, landed by lane 71318.
import { describe, expect, it } from "vitest";
import { A } from "./isolation/harness";

const { runTask, getTaskFor, taskDone } = await import("@/lib/tasks/registry");

describe("a running task's progress keeps processed and total apart", () => {
  it("onProgress(0, 7) then (3, 7): total 7 from the first report, processed 0 then 3", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const t = runTask(
      "scan",
      async (onProgress) => {
        onProgress(0, 7);
        onProgress(3, 7);
        await gate;
        return "ok";
      },
      A,
    );
    // runTask calls work synchronously before it returns the id, so read again now.
    expect(getTaskFor(t.id, A)).toMatchObject({ processed: 3, total: 7, status: "running" });
    release();
    await taskDone(t.id);
    expect(getTaskFor(t.id, A)).toMatchObject({ processed: 3, total: 7, status: "done" });
  });

  it("the first report alone (the list stored, nothing fetched) already reads total > 0", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const t = runTask(
      "scan",
      async (onProgress) => {
        onProgress(0, 12);
        await gate;
      },
      A,
    );
    expect(getTaskFor(t.id, A)?.total).toBe(12);
    expect(getTaskFor(t.id, A)?.processed).toBe(0);
    release();
    await taskDone(t.id);
  });
});
