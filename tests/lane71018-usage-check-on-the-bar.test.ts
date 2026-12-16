// Lane 71074, finding 71018-2: a dimension exactly on its bar breaches. The breach test is
// `frac >= Math.min(line * allowance, ABSOLUTE_CEILING)` in src/lib/usage-check.ts (runUsageCheck),
// and its comment says a dimension breaches when its used fraction "reaches or exceeds" the bar.
// These cases pin that inclusive edge. Copied from lane 71018's fixed-seed file (describe 71018-2),
// with its two on-the-bar expectations flipped to breach. Turso's platform API is a scripted fetch,
// the ledger an in-memory table behind vi.mock, time injected. No network, no store.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const st = vi.hoisted(() => ({ ledger: new Map<string, { calls: number; rows: number }>() }));
vi.mock("server-only", () => ({}));
vi.mock("@/lib/after-response", () => ({ afterResponse: () => {} }));
vi.mock("@/lib/db", () => ({
  ledgerAdd: async () => {},
  ledgerSet: async (d: string, reader: string, rows: number) => {
    const k = `${d}|${reader}`;
    const r = st.ledger.get(k);
    st.ledger.set(k, { calls: (r?.calls ?? 0) + 1, rows: Math.round(rows) || 0 });
  },
  ledgerDayModeledTotal: async () => 0,
}));

const { runUsageCheck } = await import("@/lib/usage-check");

function turso(orgUsage: Record<string, number>, day: { status: number; body: unknown }) {
  vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
    if (String(input).includes("/databases/")) return Response.json(day.body, { status: day.status });
    return Response.json({ organization: { usage: orgUsage } });
  });
}
const READ = { status: 200, body: { total: { rows_read: 1_000_000 } } };

beforeEach(() => {
  process.env.TURSO_PLATFORM_TOKEN = "tok";
  process.env.TURSO_ORG = "org";
  vi.useFakeTimers({ toFake: ["Date"] });
  st.ledger.clear();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("71018-2: a dimension exactly on its bar", () => {
  it("rows_read at exactly 90% of the limit late in the month reaches the ceiling and breaches", async () => {
    vi.setSystemTime(Date.UTC(2027, 0, 31, 12)); // line x 1.5 = 1.48, so the bar is the 0.9 ceiling
    turso({ rows_read: 450_000_000 }, READ);
    const { status, body } = await runUsageCheck();
    expect((body.dims as { key: string; frac: number }[])[0]).toMatchObject({ key: "rows_read", frac: 0.9 });
    expect(body.breached, "usage-check.ts 'reaches or exceeds ... or 90% absolute'").toEqual(["rows_read"]);
    expect(status).toBe(500);
  });

  it("storage_bytes at exactly its days-begun line x 1.5 (512 MiB on Nov 2 of 30 days) reaches it and breaches", async () => {
    vi.setSystemTime(Date.UTC(2026, 10, 2, 9)); // storage line 2/30, x 1.5 = 0.1 = 536,870,912 / 5 GiB
    turso({ rows_read: 1, storage_bytes: 536_870_912 }, READ);
    const { body } = await runUsageCheck();
    expect((body.dims as { key: string; frac: number }[])[3]).toMatchObject({ key: "storage_bytes", frac: 0.1 });
    expect(body.breached, "usage-check.ts 'reaches or exceeds the elapsed fraction ... times this allowance'").toEqual([
      "storage_bytes",
    ]);
  });

  it("control: one row over the ceiling breaches", async () => {
    vi.setSystemTime(Date.UTC(2027, 0, 31, 12));
    turso({ rows_read: 450_000_001 }, READ);
    const { status, body } = await runUsageCheck();
    expect(body.breached).toEqual(["rows_read"]);
    expect(status).toBe(500);
  });
});
