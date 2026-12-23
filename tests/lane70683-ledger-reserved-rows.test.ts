// Lane 70683 (hand mutant RC4 over src/lib/read-costs.ts at b036c704). RESERVED_READERS (:327-331 at 1b57aa29)
// names what the reconciliation writes, "the meter for the day, the part of it the model does not
// explain, and the marker for a day whose meter could not be read", and /usage draws those rows
// below the rule from that list (src/app/(app)/usage/ledger-days.tsx:249). usage-check.ts:216-217:
// "Both sides are written back into the ledger so /usage shows the model, the meter and the gap
// together." lane70249 checks the residual LINE and the `_platform_error` row; with "_residual"
// dropped from the list the gap's own row (its figure and its day-over-day delta) vanishes from
// /usage and every test passes. Renders the real component to markup, as lane70249 does.
import { describe, expect, it } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { LedgerRow } from "@/lib/db";

const D = "2026-12-05";
const D1 = "2026-12-04";
const r = (day: string, reader: string, modeledRows: number, calls = 1): LedgerRow => ({ day, reader, calls, modeledRows });

async function render(ledger: LedgerRow[]) {
  const { LedgerDays } = await import("@/app/(app)/usage/ledger-days");
  return renderToStaticMarkup(createElement(LedgerDays, { ledger })).replace(/<!-- -->/g, "");
}
function cells(html: string, reader: string): string[] {
  const row = html.match(new RegExp(`<tr[^>]*><td[^>]*>${reader}</td>([\\s\\S]*?)</tr>`));
  return row ? [...row[1].matchAll(/<td[^>]*>([\s\S]*?)<\/td>/g)].map((m) => m[1]) : [];
}

describe("70683: /usage draws the reconciliation's meter and gap rows", () => {
  it("RC4: a closed day shows _platform_total and _residual with their figures", async () => {
    const html = await render([
      r(D, "day_plays", 300_000, 30),
      r(D, "_platform_total", 2_000_000),
      r(D, "_residual", 1_700_000),
      r(D1, "day_plays", 100_000, 10),
    ]);
    expect(cells(html, "_platform_total").slice(0, 2)).toEqual(["1", "2,000,000"]);
    expect(cells(html, "_residual").slice(0, 2)).toEqual(["1", "1,700,000"]);
  });
});
