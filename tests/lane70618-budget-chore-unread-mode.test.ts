// Lane 70618, finding 70533-1 (test from lane 70533's tests/lane70533-budget-chore-unread-mode.test.ts):
// src/lib/budget/daily.ts read the stored mode with `getBudgetMode(0).catch(() => null)` and passed
// `stored ?? "normal"` to budgetReport, so a rejected read during a telemetry outage gave every
// unmeasured dimension "normal" and wrote it over a stored freeze. The header, daily.ts:6-8: "A source
// that does not answer leaves its dimensions unmeasured, and each keeps the mode it had in the last
// record (or, with no record, the stored app mode), so an outage never lifts economy or freeze."
//
// The rule (QUEUE 70533-1): a rejected (not absent) stored mode gives an unmeasured dimension with no
// record no mode, it takes no part in the worst, and a run with nothing measured or recorded writes no
// mode and fails where /api/cron/daily shows it.
//
// Injected: the telemetry store down (readMeter, readBudgetDay and recordBudgetDay reject: the meter
// and the last record both live there), Turso's platform API unreachable or answering, and one failed
// read of the stored mode on the core store, whose write a moment later lands.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const fail = vi.hoisted(() => ({ getMode: false, telemetry: false }));
vi.mock("@/lib/db", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/db")>();
  const boom = () => Promise.reject(new Error("store unavailable (stub)"));
  return {
    ...real,
    getBudgetMode: (...a: Parameters<typeof real.getBudgetMode>) => (fail.getMode ? boom() : real.getBudgetMode(...a)),
    readMeter: (...a: Parameters<typeof real.readMeter>) => (fail.telemetry ? boom() : real.readMeter(...a)),
    readBudgetDay: () => (fail.telemetry ? boom() : real.readBudgetDay()),
    recordBudgetDay: (...a: Parameters<typeof real.recordBudgetDay>) =>
      fail.telemetry ? boom() : real.recordBudgetDay(...a),
  };
});

const { getBudgetMode, setBudgetMode } = await import("@/lib/db");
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
  Object.assign(fail, { getMode: false, telemetry: false });
  await resetStore();
  tursoRefuses();
}, 60_000);
afterEach(() => {
  globalThis.fetch = realFetch;
});

const NOW = Date.parse("2026-10-16T09:00:00Z");

describe("runBudgetChore with the telemetry store down and the stored mode unread", () => {
  it("control: the stored mode read answering, an outage keeps freeze", async () => {
    await setBudgetMode("freeze");
    fail.telemetry = true;
    expect(await runBudgetChore(NOW)).toMatch(/^freeze/);
    expect(await getBudgetMode(0)).toBe("freeze");
  });

  it("nothing measured or recorded and the mode read rejected: the chore fails and freeze stays", async () => {
    await setBudgetMode("freeze");
    fail.telemetry = true;
    fail.getMode = true;
    let out: string | Error;
    try {
      out = await runBudgetChore(NOW);
    } catch (e) {
      out = e as Error;
    }
    fail.getMode = false;
    const after = await getBudgetMode(0);
    console.log(`[70618] chore answered: ${out instanceof Error ? `threw ${out.message}` : out}; stored mode after: ${after}`);
    expect(out).toBeInstanceOf(Error);
    expect(after).toBe("freeze");
  });

  it("the mode read rejected with Turso measured: the chore writes the measured dimensions' mode", async () => {
    await setBudgetMode("normal");
    fail.telemetry = true;
    fail.getMode = true;
    tursoReplies({ rows_read: 230_000_000, rows_written: 0 }); // rows_read freeze on Oct 16
    const out = await runBudgetChore(NOW);
    fail.getMode = false;
    expect(out).toMatch(/^freeze/);
    expect(out).toMatch(/turso_rows_read \d+% freeze/);
    expect(out).not.toMatch(/vercel_cpu_ms/); // unmeasured, unrecorded, unread: no mode, no part
    expect(await getBudgetMode(0)).toBe("freeze");
  });
});
