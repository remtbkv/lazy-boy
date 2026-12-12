// Lane 70414 (hand mutants over db.ts's budget-mode section). getBudgetMode's doc: "A failed read answers
// the memo's value for another 10 minutes if there is one, else throws", and `maxAgeMs` 0 "reads the
// store (the health check)". The block above it: "a change reaches every instance within 10 minutes for
// one meta read per instance per 10 minutes". budget-modes.test.ts pins the memo's age limit on good
// reads; nothing pinned the failed-read half or a write over an older memo in the same process.
//
// Real store (tests/setup.ts's throwaway file). The one stub wraps the owner's client (the admin
// database in Phase 1) so the budget_mode read can be made to fail, as in lane70135's test.
import { createClient } from "@libsql/client";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { getBudgetMode, setBudgetMode } from "@/lib/db";
import { currentMode } from "@/lib/budget/mode";
import { rawClient, resetStore } from "./adversarial/helpers";

const store = { down: false, modeReads: 0 };

beforeAll(() => {
  const real = createClient({ url: process.env.TURSO_DATABASE_URL as string, intMode: "number" });
  const wrapped = new Proxy(real, {
    get(target, prop, recv) {
      if (prop === "execute") {
        return async (stmt: { sql?: string; args?: unknown } | string) => {
          const args = typeof stmt === "string" ? [] : stmt.args;
          if (Array.isArray(args) && args[0] === "budget_mode" && typeof stmt !== "string" && stmt.sql?.startsWith("SELECT")) {
            store.modeReads++;
            if (store.down) throw new Error("store unavailable (stub)");
          }
          return target.execute(stmt as never);
        };
      }
      const v = Reflect.get(target, prop, recv);
      return typeof v === "function" ? v.bind(target) : v;
    },
  });
  (globalThis as unknown as { __lbUserClients?: Map<string, unknown> }).__lbUserClients = new Map([
    ["lazyboy", wrapped],
  ]);
});

const T0 = Date.parse("2026-12-11T10:00:00Z");
const at = (min: number, sec = 0) => vi.setSystemTime(T0 + min * 60_000 + sec * 1000);

async function storeMode(mode: string): Promise<void> {
  const c = await rawClient();
  await c.execute({ sql: "INSERT OR REPLACE INTO meta (key, value) VALUES ('budget_mode', ?)", args: [mode] });
}

beforeEach(async () => {
  store.down = false;
  await resetStore();
  (globalThis as unknown as { __lbBudgetMode?: unknown }).__lbBudgetMode = undefined;
  vi.useFakeTimers({ toFake: ["Date"] });
  at(0);
});
afterEach(() => {
  store.down = false;
  vi.useRealTimers();
});

describe("getBudgetMode when the store fails", () => {
  it("a failed read after a good one answers the memo, and keeps it for another 10 minutes", async () => {
    await storeMode("freeze");
    expect(await getBudgetMode()).toBe("freeze");
    // The memo has aged out; the store is down: the hot path still sees freeze, not normal.
    at(10, 0);
    store.down = true;
    expect(await getBudgetMode()).toBe("freeze");
    expect(await currentMode()).toBe("freeze");
    // For another 10 minutes no read goes to the down store.
    const reads = store.modeReads;
    at(19, 59);
    expect(await getBudgetMode()).toBe("freeze");
    expect(store.modeReads, "a read went to the store inside the refreshed 10 minutes").toBe(reads);
    // The store is back with a new mode: seen once the refreshed memo ages out, not before.
    store.down = false;
    await storeMode("economy");
    expect(await getBudgetMode()).toBe("freeze");
    at(20, 0);
    expect(await getBudgetMode()).toBe("economy");
  });

  // Lane 70710 (finding 70709-2): each failed read re-stamps the memo, so the memo's mode outlasts
  // the first renewal and holds through an outage of any length.
  it("the store still down at minute 20: one more failed read, and the hot path still sees freeze", async () => {
    await storeMode("freeze");
    expect(await getBudgetMode()).toBe("freeze");
    store.down = true;
    at(10, 0);
    expect(await currentMode()).toBe("freeze");
    const reads = store.modeReads;
    at(20, 0);
    expect(await currentMode()).toBe("freeze");
    expect(store.modeReads, "the renewed memo aged out, so minute 20 reads the store once").toBe(reads + 1);
  });

  it("maxAgeMs 0 (the health check) throws on a failed read even with a memo", async () => {
    await storeMode("economy");
    expect(await getBudgetMode()).toBe("economy");
    store.down = true;
    await expect(getBudgetMode(0)).rejects.toThrow("store unavailable");
  });

  it("no memo: a failed read throws, and the hot path reads it as normal", async () => {
    store.down = true;
    await expect(getBudgetMode()).rejects.toThrow("store unavailable");
    expect(await currentMode()).toBe("normal");
  });
});

describe("setBudgetMode in a process that already holds a memo", () => {
  it("the write is seen at once, not after the old memo ages out", async () => {
    await storeMode("normal");
    expect(await currentMode()).toBe("normal");
    at(1);
    await setBudgetMode("freeze");
    expect(await currentMode()).toBe("freeze");
  });
});
