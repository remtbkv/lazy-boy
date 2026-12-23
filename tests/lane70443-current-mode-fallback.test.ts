// Lane 70443 (hand mutants over the budget mode and two small routes): currentMode() is the mode
// as a hot path reads it, "normal when nothing is stored, or when the store cannot say and this
// process has no memo (the path's own reads fail on the same outage; the mode must not add a
// second failure)" (src/lib/budget/mode.ts:1-5). budget-modes.test.ts holds the nothing-stored half against the
// real store; this holds the thrown half, with db.ts's getBudgetMode stubbed, so a catch that
// answers another mode (mutant B2) or rethrows (B3) fails here.
import { beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({ next: (async () => null) as () => Promise<string | null>, calls: [] as unknown[][] }));
vi.mock("@/lib/db", () => ({
  getBudgetMode: async (...args: unknown[]) => {
    db.calls.push(args);
    return db.next();
  },
}));

const { currentMode } = await import("@/lib/budget/mode");

describe("currentMode's fallback (lane 70443, B1 B2 B3 B5)", () => {
  beforeEach(() => {
    db.calls = [];
  });

  it("a read that throws is normal, and does not throw", async () => {
    db.next = async () => {
      throw new Error("store down");
    };
    await expect(currentMode()).resolves.toBe("normal");
  });

  it("nothing stored is normal", async () => {
    db.next = async () => null;
    expect(await currentMode()).toBe("normal");
  });

  it("a stored mode passes through, read through the memo (no max-age argument)", async () => {
    for (const m of ["economy", "freeze", "normal"]) {
      db.next = async () => m;
      expect(await currentMode()).toBe(m);
    }
    expect(db.calls).toEqual([[], [], []]);
  });
});
