// Lane 71256 (hand mutant R6): src/lib/tasks/registry.ts:46-48 "Evict long-finished tasks ...
// Only touches done/error tasks past the TTL", and ARCHITECTURE.md "createTask runs a TTL sweep
// that evicts `done|error` tasks older than 10 min". lane70219 and lane70224 sweep only `done`
// tasks, so the sweep reading `(t.status === "done")` alone (failed tasks kept forever) passes them.
//
// Real chain: registry.ts only. The clock is faked (Date only).
// Finding 71256-1, landed by lane 71318.
import { afterEach, describe, expect, it, vi } from "vitest";
import { A } from "./isolation/harness";

const { runTask, getTaskFor, taskDone } = await import("@/lib/tasks/registry");

afterEach(() => {
  vi.useRealTimers();
});

describe("the sweep evicts a failed task 10 min after it failed", () => {
  it("an error task is there 9 min later and gone at 11 min", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.parse("2026-12-17T10:00:00Z"));
    const bad = runTask("bad", async () => {
      throw new Error("boom");
    }, A);
    await taskDone(bad.id);
    expect(getTaskFor(bad.id, A)).toMatchObject({ status: "error", error: "boom" });
    vi.setSystemTime(Date.parse("2026-12-17T10:09:00Z"));
    await taskDone(runTask("b", async () => 1, A).id); // createTask sweeps
    expect(getTaskFor(bad.id, A)?.status).toBe("error");
    vi.setSystemTime(Date.parse("2026-12-17T10:11:00Z"));
    await taskDone(runTask("c", async () => 1, A).id);
    expect(getTaskFor(bad.id, A)).toBeUndefined();
  });
});
