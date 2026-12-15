// Lane 70870 (hand mutants over src/app/(app)/usage/budget-section.tsx at main 3cf3996c), finding 70870-6.
// No case held a dimension DIMS does not name, so the fallback (:50 `{ name: r.dimension, fmt: count }`) could lose the raw id and the suite still passed.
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

describe("70870-6: a dimension DIMS does not name", () => {
  it("shows its raw id and a plain count", () => {
    const t = render([row("turso_storage_bytes", 1_234_567, 2_469_134, 5_000_000_000, "economy")]).trs;
    console.log(`[70870 unknown] ${JSON.stringify(t)}`);
    expect(t).toEqual([["turso_storage_bytes of 5,000,000,000", "1,234,567", "2,469,134", "0%", "economy"]]);
  });
});
