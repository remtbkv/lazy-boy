// Lane 70683 (hand mutants over src/lib/budget/daily.ts at b036c704, after 74bd296f). The header,
// daily.ts:6-12: "A source that does not answer leaves its dimensions unmeasured, and each keeps the
// mode it had in the last record (or, with no record, the stored app mode), so an outage never
// lifts economy or freeze. An absent stored mode counts as normal; a read of it that fails leaves
// such a dimension (unmeasured, no record) with no mode, so it takes no part in the app's mode and
// is not recorded". tests/lane70618-budget-chore-unread-mode.test.ts holds the rejected read with
// the telemetry store down (no record to read). Three cases it leaves open, each named for the
// one-line mutant of :30, :38 or :44 it fails on:
//   BD2  :38 `d.used !== null || prev[d.dimension] !== undefined` as `d.used !== null`
//   BD4  :30 `(m) => m ?? "normal"` as `(m) => m`
//   BD8  :44 `known.map(...)` as `full.dims.map(...)`
// Real chain: daily.ts, budget.ts, the local store. Stubbed: Turso's platform API (fetch), and the
// core store's read of the stored mode made to reject.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const fail = vi.hoisted(() => ({ getMode: false }));
vi.mock("@/lib/db", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/db")>();
  return {
    ...real,
    getBudgetMode: (...a: Parameters<typeof real.getBudgetMode>) =>
      fail.getMode ? Promise.reject(new Error("store unavailable (stub)")) : real.getBudgetMode(...a),
  };
});

const { getBudgetMode, readBudgetDay } = await import("@/lib/db");
const { runBudgetChore } = await import("@/lib/budget/daily");
const { resetStore } = await import("./adversarial/helpers");

const realFetch = globalThis.fetch;
function tursoRefuses() {
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    if (String(input).startsWith("https://api.turso.tech/")) throw new Error("connect ECONNREFUSED");
    return realFetch(input);
  }) as typeof fetch;
}
function tursoReplies(usage: Record<string, number>) {
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    if (!String(input).startsWith("https://api.turso.tech/")) return realFetch(input);
    return Response.json({ organization: { usage } });
  }) as typeof fetch;
}

beforeEach(async () => {
  process.env.TURSO_PLATFORM_TOKEN = "platform-token";
  process.env.TURSO_ORG = "org";
  fail.getMode = false;
  await resetStore();
  tursoRefuses();
}, 60_000);
afterEach(() => {
  globalThis.fetch = realFetch;
});

const NOW = Date.parse("2026-10-16T09:00:00Z");
const DAY = 24 * 3_600_000;
const VERCEL = ["vercel_cdn_requests", "vercel_cpu_ms", "vercel_invocations", "vercel_origin_bytes"];

describe("70683: the stored mode unread, the telemetry store up", () => {
  it("BD2: a recorded Turso freeze holds through Turso's outage (the record, not the read, carries it)", async () => {
    tursoReplies({ rows_read: 230_000_000, rows_written: 0 }); // rows_read freeze on Oct 16
    expect(await runBudgetChore(NOW)).toMatch(/^freeze/);
    tursoRefuses();
    fail.getMode = true;
    const out = await runBudgetChore(NOW + DAY);
    fail.getMode = false;
    expect(out).toMatch(/^freeze/);
    expect(out).toMatch(/turso_rows_read unmeasured freeze/);
    expect(await getBudgetMode(0)).toBe("freeze");
  });

  it("BD8: with no record, the unmeasured Turso dimensions are left out of the record", async () => {
    fail.getMode = true;
    const out = await runBudgetChore(NOW);
    fail.getMode = false;
    expect(out).toMatch(/^normal/);
    expect(out).not.toMatch(/turso_/);
    expect((await readBudgetDay()).map((r) => r.dimension).sort()).toEqual(VERCEL);
  });
});

describe("70683: an absent stored mode counts as normal (:8, :28-31)", () => {
  it("BD4: no stored mode, no record, Turso down: the Turso dimensions are kept at normal and recorded", async () => {
    expect(await getBudgetMode(0)).toBeNull();
    const out = await runBudgetChore(NOW);
    expect(out).toMatch(/turso_rows_read unmeasured normal/);
    expect((await readBudgetDay()).map((r) => r.dimension).sort()).toEqual(
      ["turso_rows_read", "turso_rows_written", ...VERCEL].sort(),
    );
  });
});
