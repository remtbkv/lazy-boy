// Lane 70271, findings 70158-2 and 70158-3 (ported from lane 70158's hand-mutant pins).
// src/lib/usage-check.ts: fetchOrgUsage's `if (!res.ok) throw` (a refused org read names its
// status, so the quota alarm and the health check blame the token and not the body), and the
// pace verdict's numbers: DEFAULT_ALLOWANCE 1.5, ABSOLUTE_CEILING 0.9 and storage's daysInMonth.
// The header's rule: a dimension breaches past "1.5× the even pace, or 90% absolute". Each pin
// sits between the line at main and the line on its mutant (U17, U13, U12, U19 in lane 70158's
// REPORT.md); the storage case under the line is the control, green on every one of them.
//
// Turso's platform API is a stubbed fetch; the ledger is a recorded mock. No store, no network.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("@/lib/after-response", () => ({ afterResponse: () => {} }));
vi.mock("@/lib/db", () => ({
  ledgerAdd: async () => {},
  ledgerSet: async () => {},
  ledgerDayModeledTotal: async () => 0,
}));

const { runUsageCheck, fetchOrgUsage } = await import("@/lib/usage-check");

// The org's month-to-date usage; yesterday's day read answers 500 (the reconciliation is
// recorded as unavailable and never alarms, so the status is the pace verdict's alone).
function turso(usage: Record<string, number>) {
  vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
    if (String(input).includes("/databases/")) return Response.json({}, { status: 500 });
    return Response.json({ organization: { usage } });
  });
}
const GIB = 1024 ** 3;
const dim = (body: Record<string, unknown>, key: string) =>
  (body.dims as { key: string; breach: boolean }[]).find((d) => d.key === key)!;

beforeEach(() => {
  process.env.TURSO_PLATFORM_TOKEN = "platform-token";
  process.env.TURSO_ORG = "org";
  vi.useFakeTimers({ toFake: ["Date"] });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("70158-2: a refused org usage read", () => {
  it("control: a 200 with the documented shape resolves to its usage", async () => {
    turso({ rows_read: 1_000 });
    await expect(fetchOrgUsage()).resolves.toEqual({ rows_read: 1_000 });
  });

  it("U17: an expired platform token's 401 names its status, not a body-shape problem", async () => {
    vi.stubGlobal("fetch", async () => Response.json({ error: "token is expired" }, { status: 401 }));
    await expect(fetchOrgUsage()).rejects.toThrow("platform API 401");
    vi.setSystemTime(Date.parse("2026-12-10T09:00:00Z"));
    const { status, body } = await runUsageCheck();
    expect(status).toBe(500);
    expect(body.error).toBe("platform API 401");
  });
});

describe("70158-3: the pace verdict's numbers", () => {
  it("control (U4/U5): storage is paced on the days begun: 47% stored on Dec 10 is under 10/31 x 1.5", async () => {
    vi.setSystemTime(Date.parse("2026-12-10T09:00:00Z"));
    turso({ rows_read: 1, storage_bytes: Math.round(0.47 * 5 * GIB) });
    const { status, body } = await runUsageCheck();
    expect(dim(body, "storage_bytes").breach).toBe(false);
    expect(body.breached).toEqual([]);
    expect(status).toBe(200);
  });

  it("U2/U13: Dec 25, 12:00 UTC, rows read at 92% of the limit is past the 90% ceiling, a breach", async () => {
    vi.setSystemTime(Date.parse("2026-12-25T12:00:00Z"));
    turso({ rows_read: 460_000_000 });
    const { status, body } = await runUsageCheck();
    // the elapsed line is 24.5/31 x 1.5 = 1.19, so the 0.9 ceiling is the line
    expect(body.breached).toEqual(["rows_read"]);
    expect(status).toBe(500);
  });

  it("U12: Dec 10, 09:00 UTC, half the rows read is past 1.5x the even pace (0.454), a breach", async () => {
    vi.setSystemTime(Date.parse("2026-12-10T09:00:00Z"));
    turso({ rows_read: 250_000_000 });
    const { body } = await runUsageCheck();
    expect(body.allowance).toBe(1.5);
    expect(body.breached).toEqual(["rows_read"]);
  });

  it("U19: 60% stored on Dec 10 is past 10/31 x 1.5 (0.48), a breach", async () => {
    vi.setSystemTime(Date.parse("2026-12-10T09:00:00Z"));
    turso({ rows_read: 1, storage_bytes: Math.round(0.6 * 5 * GIB) });
    const { body } = await runUsageCheck();
    expect(dim(body, "storage_bytes").breach).toBe(true);
    expect(body.breached).toEqual(["storage_bytes"]);
  });
});
