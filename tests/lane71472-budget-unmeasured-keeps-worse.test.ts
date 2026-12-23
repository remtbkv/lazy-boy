// Lane 71472, finding 71014-1 (Rem's decision C, Dec 18): in runBudgetChore a dimension the run
// could not measure keeps the worse of its last-record mode and the stored app mode. Before it, the
// unmeasured dimension took the last record's mode alone (budget.ts `prev[dimension] ??
// fallbackPrev`), so a record write that failed soft (daily.ts: "The record going to the telemetry
// store fails soft") the day a dimension rose to freeze left an older "normal" record as the last
// one, and the next outage of that dimension's source wrote normal over the stored freeze, against
// daily.ts's header: "so an outage never lifts economy or freeze". The sequence is lane 71014's
// shrunk case (seeds 71014 case 4 and case 77, 1 case 63, 12648430 case 0): day 0 all normal and
// recorded; day 2 turso_rows_written at 90% goes to freeze, its record write fails, freeze is
// stored; day 3 Turso's figure is missing. Every db.ts and usage-check.ts call is a fake over an
// in-memory store (budget_days keyed by (day, dimension); one meta value); `now` injected.
import { beforeEach, describe, expect, it, vi } from "vitest";

const S = vi.hoisted(() => ({
  store: new Map<string, Map<string, Record<string, unknown>>>(),
  meta: null as string | null,
  f: { meter: false, turso: false, record: false },
  meter: { cpuUs: 0, invocations: 0, bytes: 0 },
  turso: {} as Record<string, number>,
}));
vi.mock("@/lib/db", () => ({
  readMeter: async () => {
    if (S.f.meter) throw new Error("meter down (stub)");
    return { ...S.meter, lastAt: null };
  },
  readBudgetDay: async () => {
    const days = [...S.store.keys()].sort();
    return days.length ? [...S.store.get(days[days.length - 1])!.values()].map((r) => ({ ...r })) : [];
  },
  recordBudgetDay: async (rows: Record<string, unknown>[]) => {
    if (S.f.record) throw new Error("record write failed (stub)");
    for (const r of rows) {
      const day = String(r.day);
      if (!S.store.has(day)) S.store.set(day, new Map());
      S.store.get(day)!.set(String(r.dimension), { ...r });
    }
  },
  getBudgetMode: async () => (S.meta === "normal" || S.meta === "economy" || S.meta === "freeze" ? S.meta : null),
  setBudgetMode: async (m: string) => {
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
/** Month-to-date that projects to share `f` of the dimension's hard limit at `now`. */
function usedFor(dim: Dim, f: number, now: number): number {
  const { start, end } = B.monthSpan(now);
  return (Math.max(0, f * B.HARD_LIMITS[dim] - B.OTHER_PROJECTS[dim]) * Math.max(now - start, H)) / (end - start);
}
/** Every dimension at 10% of its limit except turso_rows_written at `written`. */
function day(now: number, written: number, faults: Partial<typeof S.f> = {}) {
  S.meter = {
    cpuUs: usedFor("vercel_cpu_ms", 0.1, now) * 1000,
    invocations: usedFor("vercel_invocations", 0.1, now),
    bytes: usedFor("vercel_origin_bytes", 0.1, now),
  };
  S.turso = { rows_read: usedFor("turso_rows_read", 0.1, now), rows_written: usedFor("turso_rows_written", written, now) };
  Object.assign(S.f, { meter: false, turso: false, record: false }, faults);
}

const T0 = Date.parse("2026-11-26T11:24:00Z");

/** Day 0 normal and recorded; day 2 turso_rows_written at 90%: freeze stored, record not. */
async function freezeUnrecorded() {
  day(T0, 0.1);
  expect(await runBudgetChore(T0)).toMatch(/^normal/);
  day(T0 + 2 * DAY, 0.9, { record: true });
  expect(await runBudgetChore(T0 + 2 * DAY)).toMatch(/^freeze: .*turso_rows_written 90% freeze.*\(record not stored\); turso by database/); // 71767's line follows
  expect(S.meta).toBe("freeze");
  expect([...S.store.keys()]).toEqual(["2026-11-26"]);
}

beforeEach(() => {
  S.store = new Map();
  S.meta = "normal";
});

describe("71014-1: an unmeasured dimension keeps the worse of its last record and the stored mode", () => {
  it("Turso's platform API down on day 3 keeps freeze", async () => {
    await freezeUnrecorded();
    day(T0 + 3 * DAY, 0.1, { turso: true });
    const out = await runBudgetChore(T0 + 3 * DAY);
    expect(out).toMatch(/turso_rows_written unmeasured freeze/);
    expect(out).toMatch(/^freeze/);
    expect(S.meta).toBe("freeze");
    expect(S.store.get("2026-11-29")!.get("turso_rows_written")!.mode).toBe("freeze");
  });

  it("Turso's 200 without rows_written on day 3 keeps freeze", async () => {
    await freezeUnrecorded();
    day(T0 + 3 * DAY, 0.1);
    S.turso = { rows_read: S.turso.rows_read };
    const out = await runBudgetChore(T0 + 3 * DAY);
    expect(out).toMatch(/turso_rows_written unmeasured freeze/);
    expect(out).toMatch(/turso_rows_read 10% normal/);
    expect(S.meta).toBe("freeze");
  });

  it("both sources down on day 3 (nothing measured) keeps freeze", async () => {
    await freezeUnrecorded();
    day(T0 + 3 * DAY, 0.1, { meter: true, turso: true });
    const out = await runBudgetChore(T0 + 3 * DAY);
    expect(out).toMatch(/^freeze/);
    expect(out).not.toMatch(/ normal/);
    expect(S.meta).toBe("freeze");
  });

  it("known answer: a measured drop on day 3 still lowers the mode to normal", async () => {
    await freezeUnrecorded();
    day(T0 + 3 * DAY, 0.1);
    const out = await runBudgetChore(T0 + 3 * DAY);
    expect(out).toMatch(/^normal: /);
    expect(out).toMatch(/turso_rows_written 10% normal/);
    expect(S.meta).toBe("normal");
  });
});
