// Lane 70871 (hand mutants over src/lib/budget/daily.ts since 74bd296f). The health check reads the stored
// mode and the daily record and takes the worst of them, and says why (src/app/api/cron/health/route.ts:54-56):
// "the chores write the record before the mode, so a failed mode write leaves only the record saying
// economy". daily.ts:11-12: "The record going to the telemetry store fails soft; the mode is the one write
// that has to land, and its failure fails the chore". tests/lane70220-budget-chore-probes.test.ts holds the
// failed mode write failing the chore, not the record it leaves. Mutant 26 (daily.ts:43-49, the
// `await setBudgetMode(mode)` moved above `recordBudgetDay`) passes it, and with it a failed mode write
// leaves no record of the day's freeze, so the health check sees the old stored mode alone.
//
// Real chain: daily.ts, budget.ts, the local store. Stubbed: Turso's platform API (fetch), and the mode
// write made to reject.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const fail = vi.hoisted(() => ({ setMode: false }));
vi.mock("@/lib/db", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/db")>();
  return {
    ...real,
    setBudgetMode: (...a: Parameters<typeof real.setBudgetMode>) =>
      fail.setMode ? Promise.reject(new Error("store unavailable (stub)")) : real.setBudgetMode(...a),
  };
});

const { getBudgetMode, readBudgetDay } = await import("@/lib/db");
const { runBudgetChore } = await import("@/lib/budget/daily");
const { resetStore } = await import("./adversarial/helpers");

const realFetch = globalThis.fetch;

beforeEach(async () => {
  process.env.TURSO_PLATFORM_TOKEN = "platform-token";
  process.env.TURSO_ORG = "org";
  fail.setMode = false;
  await resetStore();
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    if (!String(input).startsWith("https://api.turso.tech/")) return realFetch(input);
    return Response.json({ organization: { usage: { rows_read: 230_000_000, rows_written: 0 } } }); // freeze on Oct 16
  }) as typeof fetch;
}, 60_000);
afterEach(() => {
  globalThis.fetch = realFetch;
});

const NOW = Date.parse("2026-10-16T09:00:00Z");

describe("70871: the record lands before the mode write", () => {
  it("a failed mode write fails the chore and leaves the day's record saying freeze", async () => {
    fail.setMode = true;
    await expect(runBudgetChore(NOW)).rejects.toThrow("store unavailable (stub)");
    fail.setMode = false;
    expect(await getBudgetMode(0)).toBeNull();
    const by = Object.fromEntries((await readBudgetDay()).map((r) => [r.dimension, r]));
    expect(by.turso_rows_read).toMatchObject({ day: "2026-10-16", mode: "freeze" });
  });
});
