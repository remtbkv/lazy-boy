// Lane 72722 (Rem's call Q28 A, Dec 23, 2026: hide a day's error marker once the day has a real
// total). Landed from lane 71018's fixed-seed test (its 71018-1 cases only; 71018-2 is a separate item).
// Lane 71018, fixed-seed cases shrunk from tests/lane71018-sweep.test.ts (seed 71018; seeds 4242 and
// 900913 shrink to the same shapes). Turso's platform API is a scripted fetch, the ledger an
// in-memory table behind vi.mock, time injected. No network, no store.
//
// 71018-1: two runs on one UTC day (the daily chore at 09:00 UTC and the cron-job.org call both
// reconcile yesterday, usage-check.ts:25-26 and route.ts:5-6), the first day read refused and the
// second read: the ledger holds `_platform_error` and `_platform_total` for the same day, and /usage
// draws the error row on a day the meter was read, against src/app/(app)/usage/ledger-days.tsx:247-248
// "`_platform_error` only appears on a day the meter could not be read at all." Same in the other order.
//
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LedgerRow } from "@/lib/db";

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
const REFUSED = { status: 500, body: {} };
const READ = { status: 200, body: { total: { rows_read: 1_000_000 } } };

async function render(): Promise<string> {
  const ledger: LedgerRow[] = [...st.ledger].map(([k, v]) => {
    const [day, reader] = k.split("|");
    return { day, reader, calls: v.calls, modeledRows: v.rows };
  });
  const { LedgerDays } = await import("@/app/(app)/usage/ledger-days");
  return renderToStaticMarkup(createElement(LedgerDays, { ledger })).replace(/<!-- -->/g, "");
}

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

describe("71018-1: a day read by one run and refused by another", () => {
  // seed 71018, P2 case 1, shrunk to two runs an hour apart on 2027-02-28 (UTC)
  const T1 = 1803773794465; // 2027-02-28T10:16:34.465Z
  const T2 = T1 + 3_600_000;

  it("refused, then read: /usage shows no _platform_error on 2027-02-27", async () => {
    vi.setSystemTime(T1);
    turso({ rows_read: 1 }, REFUSED);
    await runUsageCheck();
    vi.setSystemTime(T2);
    turso({ rows_read: 1 }, READ);
    await runUsageCheck();
    const html = await render();
    expect(html).toContain("1,000,000 billed"); // the meter was read for the day
    expect(html, "ledger-days.tsx:247-248: _platform_error on a day the meter was read").not.toContain(">_platform_error<");
  });

  it("read, then refused: /usage shows no _platform_error on 2027-02-27", async () => {
    vi.setSystemTime(T1);
    turso({ rows_read: 1 }, READ);
    await runUsageCheck();
    vi.setSystemTime(T2);
    turso({ rows_read: 1 }, REFUSED);
    await runUsageCheck();
    const html = await render();
    expect(html).toContain("1,000,000 billed");
    expect(html, "ledger-days.tsx:247-248: _platform_error on a day the meter was read").not.toContain(">_platform_error<");
  });

  it("control: refused on every run shows the error row and no billed line", async () => {
    for (const t of [T1, T2]) {
      vi.setSystemTime(t);
      turso({ rows_read: 1 }, REFUSED);
      await runUsageCheck();
    }
    const html = await render();
    expect(html).toContain(">_platform_error<");
    expect(html).not.toContain("billed");
  });
});
