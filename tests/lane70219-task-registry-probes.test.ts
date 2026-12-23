// Lane 70219 (from lane 70177's hand-mutant probe, finding 70177-1): the task registry's
// lifecycle beyond ownership and the result, which tests/isolation/process-state.test.ts holds.
// src/lib/tasks/registry.ts: the sweep "Only touches done/error tasks past the TTL — running
// ones are never dropped, and the window is long enough that a client polling its result still
// finds it"; taskDone is what after(...) keeps the invocation alive on (audit T2.10);
// clean-progress.tsx shows a failed task's `error` text in its toast and treats anything but
// "done"/"error" as still going.
//
// Each case passes at main and fails on one of the finding's mutants: the patch losing to the
// stored fields (`{ ...patch, ...t }`), a throw ending `done`, `String(e)` for the message,
// dropping `running.set(task.id, done)`, the sweep's `<` to `>`, a 10 s TTL, and sweeping
// running tasks. Times are literal minutes, not the module's constant.
//
// Real chain: registry.ts only. The clock is faked (Date only), the work is a held promise.
import { afterEach, describe, expect, it, vi } from "vitest";
import { A } from "./isolation/harness";

const { runTask, getTaskFor, taskDone } = await import("@/lib/tasks/registry");

function held<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}
const MIN = 60_000;

afterEach(() => {
  vi.useRealTimers();
});

describe("the sweep (10 min after a task finishes)", () => {
  it("a finished task is still there 9 min later, after another task starts; gone at 11 min", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.parse("2026-12-10T10:00:00Z"));
    const a = runTask("a", async () => "a's result", A);
    await taskDone(a.id);
    vi.setSystemTime(Date.parse("2026-12-10T10:09:00Z"));
    await taskDone(runTask("b", async () => 1, A).id); // createTask sweeps
    expect(getTaskFor(a.id, A)?.result).toBe("a's result");
    vi.setSystemTime(Date.parse("2026-12-10T10:11:00Z"));
    await taskDone(runTask("c", async () => 1, A).id);
    expect(getTaskFor(a.id, A)).toBeUndefined();
  });

  it("a running task with no progress for 11 min is not swept", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.parse("2026-12-10T11:00:00Z"));
    const work = held<string>();
    const slow = runTask("slow", () => work.promise, A);
    vi.setSystemTime(Date.parse("2026-12-10T11:00:00Z") + 11 * MIN);
    await taskDone(runTask("other", async () => 1, A).id);
    expect(getTaskFor(slow.id, A)).toBeDefined();
    work.resolve("done late");
    await taskDone(slow.id);
    expect(getTaskFor(slow.id, A)).toMatchObject({ status: "done", result: "done late" });
  });
});

describe("a task's end", () => {
  it("a throwing task reads status error with the thrown message as is", async () => {
    const t = runTask("fails", async () => {
      throw new Error("Spotify said no");
    }, A);
    await taskDone(t.id);
    expect(getTaskFor(t.id, A)).toMatchObject({ status: "error", error: "Spotify said no" });
  });

  it("taskDone settles only when the work does", async () => {
    const work = held<number>();
    const t = runTask("held", () => work.promise, A);
    let settled = false;
    const p = taskDone(t.id).then(() => {
      settled = true;
    });
    for (let i = 0; i < 10; i++) await Promise.resolve();
    expect(settled).toBe(false);
    work.resolve(7);
    await p;
    expect(settled).toBe(true);
    expect(getTaskFor(t.id, A)).toMatchObject({ status: "done", result: 7 });
  });
});
