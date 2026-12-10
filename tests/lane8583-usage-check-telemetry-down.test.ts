// Lane 8583, finding 70117-4 (ported from lane 70117's red test). runUsageCheck
// (src/lib/usage-check.ts) computes the Turso pace verdict from the platform API alone, then
// reconciles yesterday through `ledgerDayModeledTotal` (src/lib/db.ts), the one ledger function
// that rejects. With the telemetry store down (the Zenbook frozen or the Funnel unreachable) the
// check rejected after the verdict was known: /api/cron/usage-check answered an error instead of
// the breach, and the daily chore never wrote `quota_pace`. The fix records the reconciliation as
// unavailable, not alarmed, as the platform-error branch does.
//
// The telemetry URL is an https host whose fetch rejects at once (tests/telemetry-down.test.ts's
// "reject" mode); Turso's platform API is a stubbed fetch. No store or network is reached.
import { afterEach, describe, expect, it, vi } from "vitest";

const tel = vi.hoisted(() => {
  process.env.TELEMETRY_DATABASE_URL = "https://telemetry.invalid";
  process.env.TURSO_PLATFORM_TOKEN = "platform-token";
  process.env.TURSO_ORG = "org";
  const state = { calls: 0, dayUsage: true, monthRowsRead: 400_000_000 };
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const u = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (u.startsWith("https://telemetry.invalid")) {
      state.calls++;
      throw new TypeError("fetch failed");
    }
    // Yesterday's per-database usage: a number (the reconciliation reads the ledger), or a 500
    // (the platform-error branch, which never reads it).
    if (u.includes("/databases/")) {
      return state.dayUsage
        ? Response.json({ database: { total: { rows_read: 1_000_000 } } })
        : new Response("{}", { status: 500 });
    }
    if (u.startsWith("https://api.turso.tech/")) {
      return Response.json({ organization: { usage: { rows_read: state.monthRowsRead } } });
    }
    return realFetch(input, init);
  }) as typeof fetch;
  return state;
});

vi.mock("@/lib/after-response", () => ({ afterResponse: () => {} }));

import { runUsageCheck } from "@/lib/usage-check";

async function settle() {
  return runUsageCheck().then(
    (r) => ({ ok: true as const, r }),
    (e: unknown) => ({ ok: false as const, error: e instanceof Error ? e.message : String(e) }),
  );
}

afterEach(() => {
  vi.useRealTimers();
  tel.calls = 0;
  tel.dayUsage = true;
  tel.monthRowsRead = 400_000_000;
});

describe("70117-4: a telemetry outage does not cost the quota pace verdict", () => {
  it("Dec 10, 09:00 UTC, 400M of 500M rows read, ledger unreadable: still answers the breach", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.parse("2026-12-10T09:00:00Z"));
    const outcome = await settle();
    expect(tel.calls).toBeGreaterThan(0); // the telemetry store was asked, and was down
    expect(outcome, "runUsageCheck rejected after the pace verdict was known").toMatchObject({ ok: true });
    if (!outcome.ok) return;
    expect(outcome.r.status).toBe(500);
    expect(outcome.r.body.breached).toContain("rows_read");
    // Recorded as unavailable: no residual, no alarm on it.
    expect(outcome.r.body.reconcile).toEqual({
      day: "2026-12-09",
      platformRows: 1_000_000,
      error: "ledger unavailable",
    });
  });

  it("the same outage under the pace answers 200: an unreadable ledger is not an alarm", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.parse("2026-12-10T09:00:00Z"));
    tel.monthRowsRead = 1_000_000;
    const outcome = await settle();
    expect(outcome, "runUsageCheck rejected after the pace verdict was known").toMatchObject({ ok: true });
    if (!outcome.ok) return;
    expect(outcome.r.status).toBe(200);
    expect(outcome.r.body.ok).toBe(true);
    expect(outcome.r.body.breached).toEqual([]);
  });

  it("control: the platform API failing records the platform error, the ledger never read", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.parse("2026-12-10T09:00:00Z"));
    tel.dayUsage = false;
    const outcome = await settle();
    expect(outcome).toMatchObject({ ok: true });
    if (!outcome.ok) return;
    expect(outcome.r.status).toBe(500);
    expect(outcome.r.body.breached).toContain("rows_read");
    expect(outcome.r.body.reconcile).toEqual({ day: "2026-12-09", error: "platform day usage unavailable" });
  });
});
