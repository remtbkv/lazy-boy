// Lane 70870 (hand mutants over src/app/(app)/usage/budget-section.tsx at main 3cf3996c), finding 70870-1.
// lane70248's rows leave out vercel_cdn_requests, so CDN requests could move anywhere in DIMS (:10-17) and the suite still passed.
// Renders the real component to markup with react-dom/server, as tests/lane70248-usage-budget-section.test.ts does.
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

/** The markup, and each body row as [limit cell, so far, month at pace, of limit, mode]. */
function render(rows: BudgetDayRow[]) {
  const html = renderToStaticMarkup(createElement(BudgetSection, { rows, down: false })).replace(/<!-- -->/g, "");
  const body = html.match(/<tbody>([\s\S]*)<\/tbody>/)?.[1] ?? "";
  const text = (s: string) => s.replace(/<[^>]+>/g, "").trim();
  const trs = [...body.matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/g)].map((m) =>
    [...m[1].matchAll(/<td[^>]*>([\s\S]*?)<\/td>/g)].map((t) => text(t[1])),
  );
  return { html, trs };
}

// All six of budget.ts's dimensions, in the store's order (readBudgetDay ORDER BY dimension).
const SIX = [
  row("turso_rows_read", 100_000_000, 310_123_456.78, 500_000_000, "economy"),
  row("turso_rows_written", 1_000, 2_000, 10_000_000, "normal"),
  row("vercel_cdn_requests", 40_000, 120_000, 10_000_000, "normal"),
  row("vercel_cpu_ms", 5_400_000, 13_000_000, 14_400_000, "freeze"),
  row("vercel_invocations", 30_000, 90_000, 1_000_000, "normal"),
  row("vercel_origin_bytes", 2.5e9, 7.5e9, 100e9, "normal"),
];

describe("70870-1: the six limits in DIMS order", () => {
  it("CPU, invocations, CDN requests, origin, rows read, rows written, from the store's alphabetical order", () => {
    const names = render(SIX).trs.map((r) => r[0].replace(/ of .*/, ""));
    console.log(`[70870 order] ${JSON.stringify(names)}`);
    expect(names).toEqual([
      "Vercel active CPU",
      "Vercel invocations",
      "Vercel CDN requests",
      "Vercel origin transfer",
      "Turso rows read",
      "Turso rows written",
    ]);
  });
});
