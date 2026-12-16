// Lane 71004, findings 70969-1 and 70969-2: updateTask's patch keeps a task's id and owner, and a
// key set to undefined leaves the stored value alone. The cases are lane 70969's fixed-seed cases
// from its seeded simulation (seeds 0x70969, 12345 and 987654321; 2000 cases each), shrunk to two
// steps. Red at main df23fced, before the fix.
//
// 70969-1: src/lib/tasks/registry.ts:7-8 "Every task records the user it runs for, and only that
// user can read it back (getTaskFor)", and updateTask types the patch as
// Partial<Omit<Task, "id" | "owner">>. A patch held in a variable that carries owner or id compiles
// without a cast, and updateTask used to spread it over the stored task, so the owner and the id
// changed.
//
// 70969-2: registry.ts declares status as one of queued | running | done | error. The type-legal
// patch { status: undefined } (exactOptionalPropertyTypes is off) used to store status undefined,
// which the sweep never drops (registry.ts "Only touches done/error tasks").
import { afterEach, describe, expect, it, vi } from "vitest";
import { mintUid, type Uid } from "@/lib/identity";

const { runTask, getTaskFor, updateTask, createTask, taskDone } = await import("@/lib/tasks/registry");

const A: Uid = mintUid("aaaaaaaaaaaa");
const C: Uid = mintUid("cccccccccccc");

function held<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((res) => (resolve = res));
  return { promise, resolve };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("70969-1: a patch never moves a task's owner or id", () => {
  it("seed 0x70969 case: C's running task, then a patch carrying owner A", () => {
    const work = held<string>();
    const t = runTask("L0", () => work.promise, C);
    const patch = { processed: 128, owner: A };
    updateTask(t.id, patch);
    expect(getTaskFor(t.id, A)).toBeUndefined();
    expect(getTaskFor(t.id, C)).toMatchObject({ id: t.id, owner: C, processed: 128 });
  });

  it("seed 12345 case: C's running task, then a patch carrying id forged-109", () => {
    const work = held<string>();
    const t = runTask("L0", () => work.promise, C);
    const patch = { processed: 109, id: "forged-109" };
    updateTask(t.id, patch);
    expect(getTaskFor(t.id, C)).toMatchObject({ id: t.id, owner: C, processed: 109 });
  });
});

describe("70969-2: status stays one of queued | running | done | error", () => {
  it("seed 0x70969 case: C's running task, then { status: undefined }", () => {
    const work = held<string>();
    const t = runTask("L0", () => work.promise, C);
    updateTask(t.id, { status: undefined });
    expect(["queued", "running", "done", "error"]).toContain(getTaskFor(t.id, C)?.status);
  });

  it("consequence: a task patched to status undefined is never swept", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.parse("2026-12-15T12:00:00Z"));
    const t = createTask("L0", C);
    updateTask(t.id, { status: "done" });
    updateTask(t.id, { status: undefined });
    vi.setSystemTime(Date.parse("2026-12-15T13:00:00Z"));
    createTask("next", C); // createTask sweeps
    // A done task 60 min old is gone; the same task with status undefined used to be kept.
    expect(getTaskFor(t.id, C)).toBeUndefined();
  });
});

// Lane 71039, finding 71010-6: registry.ts:72 drops only undefined-valued keys,
// `.filter(([, v]) => v !== undefined)`, and runTask stores the work's return as it is,
// registry.ts:103 `updateTask(task.id, { status: "done", result });`. A truthiness filter would also
// drop processed 0 and a falsy result; these rows go red under it.
describe("71010-6: a falsy patch value other than undefined is stored", () => {
  it("processed 5 then 0 stores 0", () => {
    const t = createTask("L0", C);
    updateTask(t.id, { processed: 5 });
    updateTask(t.id, { processed: 0 });
    expect(getTaskFor(t.id, C)?.processed).toBe(0);
  });

  it.each([0, "", false, null])("a done task whose work returns %j keeps that result", async (value) => {
    const t = runTask("L0", async () => value, C);
    await taskDone(t.id);
    const got = getTaskFor(t.id, C);
    expect(got?.status).toBe("done");
    expect(got).toHaveProperty("result", value);
  });
});
