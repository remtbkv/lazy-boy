// Lane 70248 (finding 70210-1, from audit lane 70210's tests/lane70210-budget-section.test.ts).
// Nothing in tests/ rendered BudgetSection with rows: lane8181 renders /usage with an empty
// telemetry store, so the share, the mode colours, the row order and the formats could all change
// and the suite still passed (all 10 of the audit's mutants of budget-section.tsx survived).
// Renders the real component to markup, as tests/lane8334-ledger-pager-empty-days.test.ts does.
// The share is the projection's share of the limit, the same fraction budget.ts sets the mode
// from (src/lib/budget/budget.ts `fraction = projected / limit`).
import { describe, expect, it } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { BudgetDayRow } from "@/lib/db";
import { BudgetSection } from "@/app/(app)/usage/budget-section";

const DAY = "2026-12-09";
const row = (dimension: string, used: number | null, projected: number | null, limit: number, mode: string): BudgetDayRow => ({
  day: DAY,
  dimension,
  used,
  projected,
  limit,
  mode,
  at: 0,
});

/** Each body row as [name, so far, month at pace, of limit, mode, mode cell's class]. */
function table(rows: BudgetDayRow[], down = false) {
  const html = renderToStaticMarkup(createElement(BudgetSection, { rows, down }));
  const body = html.match(/<tbody>([\s\S]*)<\/tbody>/)?.[1] ?? "";
  const trs = [...body.matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/g)].map((m) => {
    const tds = [...m[1].matchAll(/<td class="([^"]*)">([\s\S]*?)<\/td>/g)];
    const text = (s: string) => s.replace(/<!-- -->/g, "").replace(/<[^>]+>/g, "").trim();
    return [...tds.map((t) => text(t[2])), tds[4]?.[1] ?? ""];
  });
  return { html, trs };
}

describe("BudgetSection: what Rem reads about each limit", () => {
  // Rows arrive from readBudgetDay ORDER BY dimension (alphabetical); the section reorders.
  const rows = [
    row("turso_rows_read", 100_000_000, 310_000_000, 500_000_000, "economy"),
    row("vercel_cpu_ms", 5_400_000, 13_000_000, 14_400_000, "freeze"),
    row("vercel_invocations", 0, 0, 1_000_000, "normal"),
    row("vercel_origin_bytes", null, null, 10e9, "normal"),
    row("turso_rows_written", 1_000, 5_960_000, 10_000_000, "normal"),
  ];

  it("rows follow the section's DIMS order, not the store's alphabetical order", () => {
    expect(table(rows).trs.map((r) => r[0].replace(/ of .*/, ""))).toEqual([
      "Vercel active CPU",
      "Vercel invocations",
      "Vercel origin transfer",
      "Turso rows read",
      "Turso rows written",
    ]);
  });

  it("the share is projected / limit, rounded to the nearest percent", () => {
    const t = table(rows).trs;
    expect(t[3][3]).toBe("62%"); // 310M of 500M (used/limit would be 20%)
    expect(t[4][3]).toBe("60%"); // 59.6% rounds up, so it reads at the economy bar it is under
  });

  it("CPU reads in hours: 5,400,000 ms so far is 1.50 h", () => {
    expect(table(rows).trs[0][1]).toBe("1.50 h");
    expect(table(rows).trs[0][0]).toBe("Vercel active CPU of 4.00 h");
  });

  it("a measured zero is 0 and 0%, not a dash or 'unmeasured'; an unmeasured row says so", () => {
    const t = table(rows).trs;
    expect(t[1].slice(1, 4)).toEqual(["0", "0", "0%"]);
    expect(t[2].slice(1, 4)).toEqual(["—", "—", "unmeasured"]);
  });

  it("freeze is red, economy amber, normal muted", () => {
    const t = table(rows).trs;
    expect(t[0][4]).toBe("freeze");
    expect(t[0][5]).toContain("text-destructive");
    expect(t[3][4]).toBe("economy");
    expect(t[3][5]).toContain("text-amber-400");
    expect(t[4][5]).toContain("text-muted-foreground");
    expect(t[4][5]).not.toContain("text-amber-400");
  });

  it("one recorded row is a table, not 'nothing recorded'", () => {
    const { html, trs } = table([rows[0]]);
    expect(trs).toHaveLength(1);
    expect(html).not.toContain("Nothing recorded yet");
  });

  it("a down log store says unavailable, not 'nothing recorded'", () => {
    const { html } = table([], true);
    expect(html).toContain("Unavailable");
    expect(html).not.toContain("Nothing recorded yet");
  });

  // Control: an up store with no record. None of the 10 mutants changes this branch, so it must
  // stay green on each of them; a red control means the harness broke, not the section.
  it("control: an empty, answering store reads 'Nothing recorded yet' under the plain heading", () => {
    const { html, trs } = table([]);
    expect(html).toContain("Nothing recorded yet");
    expect(html).toContain("month to date");
    expect(html).not.toContain("as of");
    expect(html).not.toContain("Unavailable");
    expect(trs).toHaveLength(0);
  });
});
