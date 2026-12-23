// Lane 71516 (findings 71361-3 and 71361-7, from mutant-sample lane 71361).
//
// 71361-3: /usage's liveCounters ran in no test, since no test set TURSO_PLATFORM_TOKEN or
// TURSO_ORG. With the token set and the org unset it must not call the platform API (the `&&`
// mutant sends the token to `.../organizations/undefined/usage`), and a non-OK answer must draw
// no counters even when its body carries `organization.usage` (the dropped `!res.ok` mutant).
// Harness: lane70173-usage-page's, with fetch stubbed.
//
// 71361-7: the reconciliation rows' Δ was only rendered with the newer day closed (lane70249,
// lane70683), so its base `prev.byReader.get(reader)?.modeledRows ?? 0` could read `0` and the
// suite still passed. With both days closed, `_platform_total` 2,000,000 after 1,800,000 is
// +200,000. Harness: lane70249's.
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { UsageTelemetry } from "@/app/(app)/usage/telemetry";
import type { LedgerRow } from "@/lib/db";

vi.mock("next/server", () => ({ after: () => {} }));
vi.mock("next/navigation", () => ({
  notFound: () => {
    throw new Error("NOT_FOUND");
  },
  redirect: () => {
    throw new Error("REDIRECT /login");
  },
}));
vi.mock("@/lib/require-user", () => ({ requirePageUser: async () => ({ uid: "aaaaaaaaaaaa", admin: true }) }));
vi.mock("@/lib/tz", () => ({ tzOffsetMinutes: async () => 0 }));
vi.mock("@/lib/db", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/db")>();
  return { ...real, forUser: () => ({ getCaptureHealth: async () => null }) };
});
vi.mock("@/app/(app)/usage/telemetry", () => ({
  loadUsageTelemetry: async () =>
    ({
      ledger: [],
      budget: [],
      spotifyCalls: [],
      client: { pages: [], opens: [], errors: [] },
      quotaWindows: [],
      down: { ledger: false, client: false, spotifyCalls: false, quotaWindows: false, budget: false },
    }) as unknown as UsageTelemetry,
}));

// A figure no other part of the page can print.
const USED = 123_456_789;
const usageBody = () => ({ organization: { usage: { rows_read: USED } } });

async function html(): Promise<string> {
  const UsagePage = (await import("@/app/(app)/usage/page")).default;
  return renderToStaticMarkup(await UsagePage()).replace(/<!-- -->/g, "");
}

describe("71361-3: /usage's live counters", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  function stubFetch(status: number) {
    const fetch = vi.fn(async () => new Response(JSON.stringify(usageBody()), { status }));
    vi.stubGlobal("fetch", fetch);
    return fetch;
  }

  it("control: token and org set, a 200 draws the counters from the org's usage URL", async () => {
    vi.stubEnv("TURSO_PLATFORM_TOKEN", "tok");
    vi.stubEnv("TURSO_ORG", "acme");
    const fetch = stubFetch(200);
    const out = await html();
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(String((fetch.mock.calls[0] as unknown[])[0])).toBe("https://api.turso.tech/v1/organizations/acme/usage");
    expect(out).toContain("123,456,789");
  });

  it("token set, org unset: the platform API is not called and no counter is drawn", async () => {
    vi.stubEnv("TURSO_PLATFORM_TOKEN", "tok");
    vi.stubEnv("TURSO_ORG", "");
    const fetch = stubFetch(200);
    const out = await html();
    console.log(`[71516 counters token-only] fetch calls=${fetch.mock.calls.length}`);
    expect(fetch).not.toHaveBeenCalled();
    expect(out).not.toContain("123,456,789");
  });

  it("a 500 carrying organization.usage draws no counter", async () => {
    vi.stubEnv("TURSO_PLATFORM_TOKEN", "tok");
    vi.stubEnv("TURSO_ORG", "acme");
    const fetch = stubFetch(500);
    const out = await html();
    console.log(`[71516 counters 500] fetch calls=${fetch.mock.calls.length} drawn=${out.includes("123,456,789")}`);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(out).not.toContain("123,456,789");
    expect(out).not.toContain(">rows_read<");
  });
});

const r = (day: string, reader: string, modeledRows: number, calls = 1): LedgerRow => ({
  day,
  reader,
  calls,
  modeledRows,
});

/** A reader's row cells as text, after the reader cell: calls, rows, rows/call, Δ rows. */
function cells(markup: string, reader: string): string[] {
  const row = markup.match(new RegExp(`<tr[^>]*><td[^>]*>${reader}</td>([\\s\\S]*?)</tr>`));
  return row ? [...row[1].matchAll(/<td[^>]*>([\s\S]*?)<\/td>/g)].map((m) => m[1]) : [];
}

describe("71361-7: the reconciliation rows' Δ with both days closed", () => {
  it("_platform_total 2,000,000 after 1,800,000 reads +200,000", async () => {
    const { LedgerDays } = await import("@/app/(app)/usage/ledger-days");
    const ledger = [
      r("2026-12-05", "day_plays", 300_000, 30),
      r("2026-12-05", "_platform_total", 2_000_000),
      r("2026-12-05", "_residual", 1_700_000),
      r("2026-12-04", "day_plays", 100_000, 10),
      r("2026-12-04", "_platform_total", 1_800_000),
      r("2026-12-04", "_residual", 1_700_000),
    ];
    const markup = renderToStaticMarkup(createElement(LedgerDays, { ledger })).replace(/<!-- -->/g, "");
    const total = cells(markup, "_platform_total");
    const residual = cells(markup, "_residual");
    console.log(`[71516 ledger Δ] _platform_total=${JSON.stringify(total)} _residual=${JSON.stringify(residual)}`);
    expect(total[1]).toBe("2,000,000");
    expect(total[3]).toBe("+200,000");
    expect(residual[3]).toBe("0");
  });
});
