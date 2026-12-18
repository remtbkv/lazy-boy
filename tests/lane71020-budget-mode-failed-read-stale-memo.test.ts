// Lane 71020, finding 71020-1 (seeded simulation of the budget mode memo, properties P8 and P9).
// mode.ts:3-5: "A failed read with a memo answers the memo's mode, freeze included, for 10 more minutes, renewed
// by each failed read, so a process keeps it through an outage of any length"; mode.ts:2-3: "normal ... when the
// store cannot say and this process has no memo". db.ts:3214-3216 says the same of getBudgetMode.
// Before lane 71073, getBudgetMode (db.ts:3205-3218 at 15bff576^) took `const memo = g.__lbBudgetMode` before its read and, when
// the read failed, answered and wrote back that snapshot. A good read or setBudgetMode in the same process while the
// read was out replaced the memo; the failed read then answered the older mode and put it back, renewed, so the
// process kept the older mode through the outage that followed. These cases pin the fix.
//
// The seam is lanes 70414/70871's: a Proxy over the owner's client answers the budget_mode SELECT and INSERT from
// an in-memory value, and here parks each SELECT until the test answers or fails it. Time is a fake Date.
import { createClient } from "@libsql/client";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { getBudgetMode, setBudgetMode } from "@/lib/db";
import { currentMode } from "@/lib/budget/mode";
import { resetStore } from "./adversarial/helpers";

type Parked = { resolve: (v: unknown) => void; reject: (e: unknown) => void };
const sim = { value: null as string | null, down: false, park: false, parked: [] as Parked[] };
const rows = () => ({ rows: sim.value === null ? [] : [{ value: sim.value }], columns: ["value"], rowsAffected: 0 });

beforeAll(async () => {
  await resetStore();
  const real = createClient({ url: process.env.TURSO_DATABASE_URL as string, intMode: "number" });
  const wrapped = new Proxy(real, {
    get(target, prop, recv) {
      if (prop === "execute") {
        return async (stmt: { sql?: string; args?: unknown } | string) => {
          const args = typeof stmt === "string" ? [] : stmt.args;
          if (Array.isArray(args) && args[0] === "budget_mode" && typeof stmt !== "string") {
            if (stmt.sql?.startsWith("SELECT")) {
              if (sim.park) return new Promise((resolve, reject) => sim.parked.push({ resolve, reject }));
              if (sim.down) throw new Error("store unavailable (stub)");
              return rows();
            }
            if (stmt.sql?.startsWith("INSERT")) {
              if (sim.down) throw new Error("store unavailable (stub)");
              sim.value = String(args[1]);
              return { rows: [], columns: [], rowsAffected: 1 };
            }
          }
          return target.execute(stmt as never);
        };
      }
      const v = Reflect.get(target, prop, recv);
      return typeof v === "function" ? v.bind(target) : v;
    },
  });
  (globalThis as unknown as { __lbUserClients?: Map<string, unknown> }).__lbUserClients = new Map([["lazyboy", wrapped]]);
  vi.useFakeTimers({ toFake: ["Date"] });
});

const T0 = Date.parse("2026-12-16T10:00:00Z");
let now = T0;
const adv = (ms: number) => vi.setSystemTime((now += ms));
const turns = async (n = 20) => {
  for (let i = 0; i < n; i++) await new Promise<void>((r) => setImmediate(r));
};
/** Starts a call and waits until its SELECT is parked; returns the call's promise, boxed (an async function
 *  returning a bare promise would wait for it). */
async function startParked<T>(call: () => Promise<T>): Promise<{ p: Promise<T> }> {
  const before = sim.parked.length;
  const p = call();
  p.catch(() => undefined);
  for (let i = 0; i < 50 && sim.parked.length === before; i++) await turns(1);
  expect(sim.parked.length, "the call did not send a read").toBe(before + 1);
  return { p };
}

beforeEach(() => {
  sim.value = null;
  sim.down = false;
  sim.park = false;
  sim.parked = [];
  (globalThis as unknown as { __lbBudgetMode?: unknown }).__lbBudgetMode = undefined;
  now = T0;
  vi.setSystemTime(now);
});

describe("71020-1: a failed read answers the memo as it stands, not the memo it took before the read", () => {
  // Shrunk from seed 71020, property P9 (runs/full/P9_failed_read_keeps_the_newer_memo_seed71020.json), with
  // the store's value and an outage of a day added to show the cost.
  it("seed 71020 P9: setBudgetMode('freeze') while a read is out, the read fails: the process keeps freeze through the outage", async () => {
    expect(await currentMode()).toBe("normal"); // a good read of nothing stored: memo null
    adv(741_956); // the memo ages out
    sim.park = true;
    const { p: a } = await startParked(() => getBudgetMode());
    sim.park = false;
    await setBudgetMode("freeze"); // this process writes freeze: memo freeze
    sim.down = true; // the outage starts
    sim.parked.shift()!.reject(new Error("store unavailable (stub)"));
    await turns();
    await a.catch(() => undefined);
    // the memo as it stood when the read failed was freeze
    adv(86_400_000);
    expect(await currentMode(), "a day into the outage, after a write of freeze in this process").toBe("freeze");
  });

  it("two hot-path reads: the later one reads freeze, the earlier one then fails: the process keeps freeze through the outage", async () => {
    sim.value = "normal";
    expect(await currentMode()).toBe("normal"); // memo normal
    adv(11 * 60_000); // aged out; the daily chores elsewhere store freeze
    sim.value = "freeze";
    sim.park = true;
    const { p: a } = await startParked(() => currentMode()); // read A goes out (its store retries are slow)
    const { p: b } = await startParked(() => currentMode()); // read B goes out
    sim.parked[1].resolve(rows()); // B reads freeze
    expect(await b).toBe("freeze");
    sim.parked[0].reject(new Error("store unavailable (stub)")); // A fails: the outage has started
    sim.parked = [];
    sim.park = false;
    sim.down = true;
    expect(await a, "A failed with the memo saying freeze").toBe("freeze");
    for (const ms of [60_000, 30 * 60_000, 86_400_000]) {
      adv(ms);
      expect(await currentMode(), `${ms} ms later in the outage`).toBe("freeze");
    }
  });

  // Shrunk from seed 20261216, property P8 (runs/full/P8_failed_read_answers_the_memo_as_it_stands_seed20261216.json).
  it("seed 20261216 P8: no memo when the read went out, a memo of freeze when it fails: currentMode answers freeze", async () => {
    sim.park = true;
    const { p: a } = await startParked(() => currentMode());
    sim.park = false;
    await setBudgetMode("freeze");
    sim.parked.shift()!.reject(new Error("store unavailable (stub)"));
    expect(await a, "the process has a memo (freeze) when the store cannot say").toBe("freeze");
  });
});
