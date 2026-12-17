// Lane 70871 (hand mutants over the budget mode memo since f47039fc). getBudgetMode's doc (db.ts:3208-3210):
// "A failed read answers the memo's value for another 10 minutes if there is one, renewed by each failed
// read, so a process keeps it through an outage of any length"; mode.ts:3-5 says the same of currentMode.
// tests/lane70414-budget-mode-memo.test.ts holds the renewal only with every failed read landing exactly
// when the memo ages out (minutes 10 and 20), where a renewal counted from the old stamp and one counted
// from the failed read agree. Mutant 22 (db.ts:3196 at 4f1015ce `at: Date.now()` as `at: memo.at + maxAgeMs`) passes
// it, and with it a hot path that first reads 30 minutes into an outage sends a read to the down store on
// every call until the stamp catches up, instead of none for 10 minutes.
// The mode answered stays freeze under the mutant: this test pins the count of reads sent to the down store
// during the outage (a cost), not the mode.
//
// Real store (tests/setup.ts's throwaway file). The one stub wraps the owner's client (the admin database in
// Phase 1) so the budget_mode read can be made to fail and counted, as in lane 70414's test.
import { createClient } from "@libsql/client";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { getBudgetMode } from "@/lib/db";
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

describe("70871: each failed read renews the memo for 10 minutes from that read", () => {
  it("a first failed read 30 minutes after the last good one holds the store off until minute 40", async () => {
    const c = await rawClient();
    await c.execute("INSERT OR REPLACE INTO meta (key, value) VALUES ('budget_mode', 'freeze')");
    expect(await getBudgetMode()).toBe("freeze");
    store.down = true;
    at(30, 0);
    expect(await currentMode()).toBe("freeze");
    const reads = store.modeReads;
    at(35, 0);
    expect(await currentMode()).toBe("freeze");
    at(39, 59);
    expect(await currentMode()).toBe("freeze");
    expect(store.modeReads, "a read went to the down store inside 10 minutes of the failed read").toBe(reads);
    // The renewed memo ages out at minute 40: one read, renewed again until minute 50.
    at(40, 0);
    expect(await currentMode()).toBe("freeze");
    expect(store.modeReads).toBe(reads + 1);
    at(49, 59);
    expect(await currentMode()).toBe("freeze");
    expect(store.modeReads, "the second renewal did not hold for 10 minutes").toBe(reads + 1);
  });
});
