// Lane 70224 (review of lane 70219, finding 70177-1's sweep). The registry's sweep is meant to drop a
// finished task 10 minutes after it FINISHED ("the window is long enough that a client polling its
// result still finds it", src/lib/tasks/registry.ts). updateTask restamps `updatedAt: Date.now()` on
// every patch, so the clock starts at the end. tests/lane70219-task-registry-probes.test.ts finishes
// its task in the same minute it starts, so a registry that kept the creation stamp
// (`updatedAt: t.updatedAt`) passes it, and a scan or reconcile that runs 12 minutes is swept the
// moment the next task starts: Clean's watcher then reads three 404s and drops the toast.
//
// Green at main; red on that mutant. Control: a task created and finished in the same minute is
// still there 9 minutes later, whichever stamp is kept.
import { afterEach, describe, expect, it, vi } from "vitest";
import { A } from "./isolation/harness";

const { runTask, getTaskFor, taskDone } = await import("@/lib/tasks/registry");

const MIN = 60_000;
const T0 = Date.parse("2026-12-10T10:00:00Z");

function held<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((res) => (resolve = res));
  return { promise, resolve };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("the sweep counts from a task's end, not its start", () => {
  it("a task that ran 12 minutes is still there 1 minute after it finished", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(T0);
    const work = held<string>();
    const long = runTask("long scan", () => work.promise, A);
    vi.setSystemTime(T0 + 12 * MIN);
    work.resolve("scanned");
    await taskDone(long.id);
    vi.setSystemTime(T0 + 13 * MIN);
    await taskDone(runTask("next", async () => 1, A).id); // createTask sweeps
    expect(getTaskFor(long.id, A)).toMatchObject({ status: "done", result: "scanned" });
  });

  it("control: a task finished in its first minute is still there 9 minutes later", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(T0);
    const quick = runTask("quick", async () => "ok", A);
    await taskDone(quick.id);
    vi.setSystemTime(T0 + 9 * MIN);
    await taskDone(runTask("next", async () => 1, A).id);
    expect(getTaskFor(quick.id, A)).toMatchObject({ status: "done", result: "ok" });
  });
});
