// Lane 70683 (hand mutants over src/lib/usage-check.ts at b036c704). Two promises of the file
// that every test in the suite let go:
//   - fetchPlatformDayUsage, :75-76: "Returns null on any failure — a hang, an error status, or a
//     body without the field. The caller records that and does NOT alarm." The suite only ever
//     answers the day read; a read that THROWS (a hang's abort, a refused connection, a body that
//     is not JSON) reaches the `catch { return null; }` at :126 in no test (mutant UC7: rethrow).
//   - :57-59: "The platform API hung for over 20 minutes on 2026-08-08. Whatever it does, it does
//     not get to hold the guard open": PLATFORM_TIMEOUT_MS = 15_000 (:59), and the org read's
//     `AbortSignal.timeout(15000)` (:142). Neither bound is read by any test (UC11, UC13: 1,500 s).
// Turso's platform API is a stubbed fetch; the ledger is a recorded mock. No store, no network.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const led = vi.hoisted(() => ({
  sets: [] as [string, string, number][],
  adds: [] as [string, number][],
  modeled: 0 as number,
}));
vi.mock("server-only", () => ({}));
// Run the after-response task now, so its ledger charge is observable.
vi.mock("@/lib/after-response", () => ({
  afterResponse: (task: () => Promise<unknown>) => {
    void task();
  },
}));
vi.mock("@/lib/db", () => ({
  ledgerAdd: async (reader: string, rows: number) => {
    led.adds.push([reader, rows]);
  },
  ledgerSet: async (day: string, reader: string, rows: number) => {
    led.sets.push([day, reader, rows]);
  },
  ledgerDayModeledTotal: async () => led.modeled,
}));

const { runUsageCheck } = await import("@/lib/usage-check");

type DayRead = () => Promise<Response>;
const inits: (RequestInit | undefined)[] = [];
function turso(day: DayRead) {
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    inits.push(init);
    if (String(input).includes("/databases/")) return day();
    return Response.json({ organization: { usage: { rows_read: 1 } } });
  });
}
const UNAVAILABLE = { day: "2026-12-09", error: "platform day usage unavailable" };

beforeEach(() => {
  process.env.TURSO_PLATFORM_TOKEN = "platform-token";
  process.env.TURSO_ORG = "org";
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(Date.parse("2026-12-10T09:00:00Z"));
  led.sets = [];
  led.adds = [];
  led.modeled = 0;
  inits.length = 0;
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("70683: a day read that throws is a gap in the instrument, not a failed check (:75-76)", () => {
  it.each([
    ["the read timing out (the 2026-08-08 hang, cut by the abort)", () => Promise.reject(new DOMException("The operation was aborted due to timeout", "TimeoutError"))],
    ["a refused connection", () => Promise.reject(new TypeError("fetch failed"))],
    ["a 200 whose body is not JSON", async () => new Response("<html>gateway</html>", { status: 200 })],
  ])("UC7: %s records _platform_error and answers 200", async (_, day) => {
    turso(day as DayRead);
    const { status, body } = await runUsageCheck();
    expect(body.reconcile).toEqual(UNAVAILABLE);
    expect(led.sets).toEqual([["2026-12-09", "_platform_error", 0]]);
    expect(status).toBe(200);
  });
});

describe("70683: neither platform read may hold the guard open (:57-59, :142)", () => {
  it("UC11/UC13: the org read and the day read each carry a 15 s abort", async () => {
    const timeout = vi.spyOn(AbortSignal, "timeout");
    turso(async () => Response.json({ total: { rows_read: 5 } }));
    await runUsageCheck();
    expect(timeout.mock.calls).toEqual([[15_000], [15_000]]);
    // Each fetch got the signal its timeout made.
    expect(inits.map((i) => i?.signal)).toEqual(timeout.mock.results.map((r) => r.value));
  });
});
