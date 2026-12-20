// Lane 70220, finding 70177-7 (test from lane 70177's hand mutants): what tests/budget-daily.test.ts leaves open in runBudgetChore
// (src/lib/budget/daily.ts). daily.ts:6-12: "A source that does not answer leaves its dimensions
// unmeasured ... The record going to the telemetry store fails soft; the mode is the one write
// that has to land, and its failure fails the chore where /api/cron/daily shows it."
//
// Real chain: daily.ts, budget.ts, the local store. Stubbed: Turso's platform API (fetch), and
// one store call at a time made to reject (the rest of @/lib/db is the real module).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const fail = vi.hoisted(() => ({ getMode: false, setMode: false, readDay: false, recordDay: false }));
vi.mock("@/lib/db", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/db")>();
  const boom = () => Promise.reject(new Error("store unavailable (stub)"));
  return {
    ...real,
    getBudgetMode: (...a: Parameters<typeof real.getBudgetMode>) => (fail.getMode ? boom() : real.getBudgetMode(...a)),
    setBudgetMode: (...a: Parameters<typeof real.setBudgetMode>) => (fail.setMode ? boom() : real.setBudgetMode(...a)),
    readBudgetDay: () => (fail.readDay ? boom() : real.readBudgetDay()),
    recordBudgetDay: (...a: Parameters<typeof real.recordBudgetDay>) =>
      fail.recordDay ? boom() : real.recordBudgetDay(...a),
  };
});

const { getBudgetMode, readBudgetDay, setBudgetMode } = await import("@/lib/db");
const { runBudgetChore } = await import("@/lib/budget/daily");
const { resetStore } = await import("./adversarial/helpers");

const realFetch = globalThis.fetch;
function tursoReplies(usage: Record<string, number>) {
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const u = String(input);
    if (!u.startsWith("https://api.turso.tech/")) return realFetch(input);
    return Response.json({ organization: { usage } });
  }) as typeof fetch;
}

beforeEach(async () => {
  process.env.TURSO_PLATFORM_TOKEN = "platform-token";
  process.env.TURSO_ORG = "org";
  Object.assign(fail, { getMode: false, setMode: false, readDay: false, recordDay: false });
  await resetStore();
  tursoReplies({ rows_read: 230_000_000, rows_written: 0 }); // freeze on Oct 16
  // 70475-12, lane 70570: the first call pays the file's first store open (resetStore); 0.8-8.5 s alone at load 31-127, past the 10 s hook default in full runs.
}, 60_000);
afterEach(() => {
  globalThis.fetch = realFetch;
});

const NOW = Date.parse("2026-10-16T09:00:00Z");

describe("runBudgetChore when one store call fails", () => {
  it("a failed mode write fails the chore (it is the one write that has to land)", async () => {
    fail.setMode = true;
    await expect(runBudgetChore(NOW)).rejects.toThrow("store unavailable (stub)");
  });

  it("a failed read of the last record still writes the mode", async () => {
    fail.readDay = true;
    await expect(runBudgetChore(NOW)).resolves.toMatch(/^freeze/);
    expect(await getBudgetMode(0)).toBe("freeze");
  });

  it("a failed read of the stored mode still writes the mode", async () => {
    await setBudgetMode("normal");
    fail.getMode = true;
    await expect(runBudgetChore(NOW)).resolves.toMatch(/^freeze/);
    fail.getMode = false;
    expect(await getBudgetMode(0)).toBe("freeze");
  });

  it("with no record and no stored mode, an unmeasured Turso starts from normal", async () => {
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      if (String(input).startsWith("https://api.turso.tech/")) throw new Error("connect ECONNREFUSED");
      return realFetch(input);
    }) as typeof fetch;
    expect(await getBudgetMode(0)).toBeNull();
    expect(await runBudgetChore(NOW)).toMatch(/^normal/);
    expect(await getBudgetMode(0)).toBe("normal");
  });

  it("names a record that did not land, and only then", async () => {
    expect(await runBudgetChore(NOW)).not.toMatch(/record not stored/);
    fail.recordDay = true;
    // 71767 (71738 row 6) appends the per-database reading after it.
    expect(await runBudgetChore(NOW)).toMatch(/\(record not stored\); turso by database/);
  });
});

describe("runBudgetChore's day", () => {
  it("a run just after midnight UTC records that UTC day", async () => {
    await runBudgetChore(Date.parse("2026-10-16T00:30:00Z"));
    const rows = await readBudgetDay();
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every((r) => r.day === "2026-10-16")).toBe(true);
  });
});
