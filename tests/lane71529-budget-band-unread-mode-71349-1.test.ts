// Lane 71529, finding 71349-1 (from lane 71349's probe, lane71349-probe-band-lifts-economy). With the
// stored-mode read rejected, daily.ts passes `stored ?? "normal"` to budgetReport, so a measured
// dimension the record lacks starts from normal, and nextMode keeps normal in the band above ROOM
// (budget.ts `return prev === "normal" ? "normal" : "economy";`). With the telemetry store down (no
// meter, no record) and Turso's rows_read at 55% of the month, the chore writes normal over a stored
// economy or freeze. Lane 71590 decided (DECIDED.md Q54) to keep that behavior and name it as the
// exception in daily.ts's header; these cases pin it, so a change to it fails here.
//
// Real chain: daily.ts, budget.ts, the local store. Stubbed: Turso's platform API (fetch), the
// telemetry store's three calls and the stored-mode read made to reject.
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
beforeEach(async () => {
  process.env.TURSO_PLATFORM_TOKEN = "platform-token";
  process.env.TURSO_ORG = "org";
  Object.assign(fail, { getMode: false, telemetry: false });
  await resetStore();
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    if (!String(input).startsWith("https://api.turso.tech/")) return realFetch(input);
    return Response.json({ organization: { usage: { rows_read: 136_000_000, rows_written: 0 } } }); // 55% on Oct 16
  }) as typeof fetch;
}, 60_000);
afterEach(() => {
  globalThis.fetch = realFetch;
});

const NOW = Date.parse("2026-10-16T09:00:00Z");

async function bandRun(stored: "economy" | "freeze", readFails: boolean) {
  await setBudgetMode(stored);
  fail.telemetry = true;
  fail.getMode = readFails;
  const out = await runBudgetChore(NOW);
  fail.getMode = false;
  return { out, after: await getBudgetMode(0) };
}

describe("71349-1: the stored-mode read rejected, no record, a measured dimension at 55%", () => {
  it("control: the stored mode read answering, economy holds in the band", async () => {
    const { out, after } = await bandRun("economy", false);
    expect(out).toMatch(/^economy: .*turso_rows_read 55% economy/);
    expect(after).toBe("economy");
  });

  it("a stored economy, unread, is taken as normal: the chore writes normal", async () => {
    const { out, after } = await bandRun("economy", true);
    // 71767 (71738 row 6) appends the per-database reading after the record's note.
    expect(out.split("; turso by database")[0]).toBe("normal: turso_rows_read 55% normal, turso_rows_written 0% normal (record not stored)");
    expect(after).toBe("normal");
  });

  it("a stored freeze, unread, is taken as normal too", async () => {
    const { out, after } = await bandRun("freeze", true);
    // 71767 (71738 row 6) appends the per-database reading after the record's note.
    expect(out.split("; turso by database")[0]).toBe("normal: turso_rows_read 55% normal, turso_rows_written 0% normal (record not stored)");
    expect(after).toBe("normal");
  });
});
