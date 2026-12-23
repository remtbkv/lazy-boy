// Lane 71529, finding 71014-2 (from lane 71014's seeded simulation of runBudgetChore, seed 1 case 0
// shrunk). A failed mode write after the record left the stored mode below the record, and a
// telemetry outage the next day (the meter, the record and Turso's API unreadable) fell back to that
// stored mode and wrote normal over the recorded freeze, against daily.ts's header "so an outage
// never lifts economy or freeze". The fix (lane 71590's decision, DECIDED.md Q55): the chore tries a
// failed mode write once more within the run; a second failure still fails the chore.
//
// Every db.ts and usage-check.ts call the chore makes is a fake over an in-memory store
// (budget_days keyed by (day, dimension), INSERT OR REPLACE; one meta value); `now` is passed in.
import { beforeEach, describe, expect, it, vi } from "vitest";

const S = vi.hoisted(() => ({
  store: new Map<string, Map<string, Record<string, unknown>>>(),
  meta: null as string | null,
  f: { meter: false, turso: false, last: false, record: false },
  /** How many of the next setBudgetMode calls reject. */
  modeFails: 0,
  modeCalls: 0,
  meter: { cpuUs: 0, invocations: 0, bytes: 0 },
  turso: {} as Record<string, number>,
}));
vi.mock("@/lib/db", () => ({
  readMeter: async () => {
    if (S.f.meter) throw new Error("meter down (stub)");
    return { ...S.meter, lastAt: null };
  },
  readBudgetDay: async () => {
    if (S.f.last) throw new Error("record read failed (stub)");
    const days = [...S.store.keys()].sort();
    return days.length ? [...S.store.get(days[days.length - 1])!.values()].map((r) => ({ ...r })) : [];
  },
  recordBudgetDay: async (rows: Record<string, unknown>[]) => {
    if (S.f.record) throw new Error("record write failed (stub)");
    for (const r of rows) {
      const day = String(r.day);
      if (!S.store.has(day)) S.store.set(day, new Map());
      S.store.get(day)!.set(String(r.dimension), { day, dimension: r.dimension, used: r.used, projected: r.projected, limit: r.limit, mode: r.mode, at: r.at });
    }
  },
  getBudgetMode: async () => (S.meta === "normal" || S.meta === "economy" || S.meta === "freeze" ? S.meta : null),
  setBudgetMode: async (m: string) => {
    S.modeCalls++;
    if (S.modeFails > 0) {
      S.modeFails--;
      throw new Error("mode write failed (stub)");
    }
    S.meta = m;
  },
}));
vi.mock("@/lib/usage-check", () => ({
  fetchOrgUsage: async () => {
    if (S.f.turso) throw new Error("platform API down (stub)");
    return { ...S.turso };
  },
}));

const { runBudgetChore } = await import("@/lib/budget/daily");
const B = await import("@/lib/budget/budget");

const H = 3_600_000;
const DAY = 24 * H;
type Dim = (typeof B.DIMENSIONS)[number];
function usedFor(dim: Dim, f: number, now: number): number {
  const { start, end } = B.monthSpan(now);
  return (Math.max(0, f * B.HARD_LIMITS[dim] - B.OTHER_PROJECTS[dim]) * Math.max(now - start, H)) / (end - start);
}
/** Every dimension projecting to 10% of its limit except those named; the faults named, the rest off. */
function day(now: number, share: Partial<Record<"inv", number>>, faults: Partial<typeof S.f> = {}, modeFails = 0) {
  const inv = share.inv ?? 0.1;
  S.meter = { cpuUs: usedFor("vercel_cpu_ms", 0.1, now) * 1000, invocations: usedFor("vercel_invocations", inv, now), bytes: usedFor("vercel_origin_bytes", 0.1, now) };
  S.turso = { rows_read: usedFor("turso_rows_read", 0.1, now), rows_written: usedFor("turso_rows_written", 0.1, now) };
  Object.assign(S.f, { meter: false, turso: false, last: false, record: false }, faults);
  S.modeFails = modeFails;
  S.modeCalls = 0;
}

const T0 = Date.parse("2026-11-26T11:24:00Z");
const OUTAGE = { meter: true, last: true, turso: true, record: true };

beforeEach(() => {
  S.store = new Map();
  S.meta = "normal";
});

describe("71014-2: a failed mode write is tried once more in the run", () => {
  it("the first mode write of a freeze fails: the retry stores freeze, and the next day's outage keeps it", async () => {
    day(T0, {});
    expect(await runBudgetChore(T0)).toMatch(/^normal/);
    day(T0 + DAY, { inv: 0.9 }, {}, 1);
    expect(await runBudgetChore(T0 + DAY)).toMatch(/^freeze: .*vercel_invocations 90% freeze/);
    expect(S.modeCalls).toBe(2);
    expect(S.meta).toBe("freeze");
    day(T0 + 2 * DAY, {}, OUTAGE);
    expect(await runBudgetChore(T0 + 2 * DAY)).toMatch(/^freeze/);
    expect(S.meta).toBe("freeze");
  });

  it("both writes fail: the chore still fails where /api/cron/daily shows it, after one retry", async () => {
    day(T0, { inv: 0.9 }, {}, 2);
    await expect(runBudgetChore(T0)).rejects.toThrow("mode write failed (stub)");
    expect(S.modeCalls).toBe(2);
    expect(S.meta).toBe("normal");
  });

  it("a mode write that lands is made once", async () => {
    day(T0, { inv: 0.9 });
    expect(await runBudgetChore(T0)).toMatch(/^freeze/);
    expect(S.modeCalls).toBe(1);
    expect(S.meta).toBe("freeze");
  });
});
