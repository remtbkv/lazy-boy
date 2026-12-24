// Lane 70249 (finding 70210-3, from audit lane 70210's tests/lane70210-ledger-days-reconciliation.test.ts).
// lane8334 holds the /usage ledger pager's calendar days and the Δ column on a day_plays-only
// ledger; nothing rendered a day the daily reconciliation had closed, so the residual line
// (residualVerdict's argument order, the `_platform_total` row it reads), the reserved rows'
// split out of the modeled total, the UTC day label, the `_platform_error` row, the
// unknown-reader block and the 100-per-call and zero-residual edges could each change and the
// suite still passed. Renders the real component to markup, as lane8334 does. TZ is New York so
// a label read in the runtime's zone would land on the day before.
import { describe, expect, it, vi } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { LedgerRow } from "@/lib/db";

vi.hoisted(() => {
  process.env.TZ = "America/New_York";
});

const D = "2026-12-05"; // a Saturday in UTC
const D1 = "2026-12-04";
const r = (day: string, reader: string, modeledRows: number, calls = 1): LedgerRow => ({
  day,
  reader,
  calls,
  modeledRows,
});

async function render(ledger: LedgerRow[]) {
  const { LedgerDays } = await import("@/app/(app)/usage/ledger-days");
  return renderToStaticMarkup(createElement(LedgerDays, { ledger })).replace(/<!-- -->/g, "");
}

/** A reader's row cells as text, after the reader cell: calls, rows, rows/call, Δ rows. */
function cells(html: string, reader: string): string[] {
  const row = html.match(new RegExp(`<tr[^>]*><td[^>]*>${reader}</td>([\\s\\S]*?)</tr>`));
  return row ? [...row[1].matchAll(/<td[^>]*>([\s\S]*?)<\/td>/g)].map((m) => m[1]) : [];
}

describe("control: a one-day ledger with no reconciliation rows", () => {
  it("shows the day, its modeled total and the day_plays row, and no billed line", async () => {
    const html = await render([r(D, "day_plays", 10, 1)]);
    expect(html).toContain(">2026-12-05<");
    expect(html).toContain(">10 modeled<");
    expect(cells(html, "day_plays")).toEqual(["1", "10", "10.0", "—"]);
    expect(html).not.toContain("billed");
  });
});

describe("a day the daily reconciliation has closed", () => {
  const closed = [
    r(D, "day_plays", 300_000, 30),
    r(D, "_platform_total", 2_000_000),
    r(D, "_residual", 1_700_000),
    r(D1, "day_plays", 100_000, 10),
  ];

  it("the modeled total leaves the reserved rows out", async () => {
    expect(await render(closed)).toContain(">300,000 modeled<");
  });

  it("the residual line is platform minus ledger, against the shipped bar, and alarms", async () => {
    const html = await render(closed);
    expect(html).toContain("2,000,000 billed · residual +1,700,000 against a 1,000,000 bar");
    expect(html).toContain("unexplained, this is the alarm condition");
  });

  it("_platform_error only shows on a day that has one", async () => {
    expect(await render(closed)).not.toContain(">_platform_error<");
    // readLedger returns the window grouped newest day first, so the row goes with its day.
    // On a day with no real total (lane 72722, Q28 A: a day with one hides the marker).
    expect(await render([r(D, "_platform_error", 0), r(D, "day_plays", 300_000, 30)])).toContain(">_platform_error<");
    expect(await render([r(D, "_platform_error", 0), ...closed])).not.toContain(">_platform_error<");
  });

  it("an exact residual of zero reads +0", async () => {
    const html = await render([r(D, "day_plays", 500_000), r(D, "_platform_total", 500_000)]);
    expect(html).toContain("residual +0 against");
  });
});

describe("labels and per-call figures", () => {
  it("the day label is the UTC day the row names, whatever the runtime's zone", async () => {
    expect(await render([r(D, "day_plays", 10)])).toContain(">Sat, Dec 5 UTC<");
  });

  it("a figure of exactly 100 rows a call drops the decimal", async () => {
    expect(cells(await render([r(D, "day_plays", 1_000, 10)]), "day_plays")[2]).toBe("100");
  });

  it("a reader read-costs.ts doesn't name is shown once, after the known block", async () => {
    const html = await render([r(D, "day_plays", 10), r(D, "zz_new_path", 7, 1)]);
    expect(cells(html, "zz_new_path").slice(0, 2)).toEqual(["1", "7"]);
    expect(html.match(/>day_plays</g)).toHaveLength(1);
    expect(html.indexOf(">zz_new_path<")).toBeGreaterThan(html.indexOf(">day_plays<"));
  });
});

// Lane 71643 (finding 71361-8): ledger-days.tsx says "A reader with nothing on this day still
// holds its line, dimmed", but no case read a row's class, so a negated dim test in the reader
// block or `!row || ...` in the reserved block (present rows dimmed, absent ones at full
// strength) passed the suite.
/** The class tokens of a reader's `<tr>`. */
function rowClass(html: string, reader: string): string[] {
  const tr = html.match(new RegExp(`<tr([^>]*)><td[^>]*>${reader}</td>`));
  return (tr?.[1].match(/class="([^"]*)"/)?.[1] ?? "").split(/\s+/).filter(Boolean);
}

describe("which rows are dimmed: a reader with nothing on the day, in each block", () => {
  // day_plays and _platform_total have rows on D; sync_tick_steady and _residual have none.
  const day = [r(D, "day_plays", 300, 3), r(D, "_platform_total", 500)];

  it("the reader block dims the absent reader and draws the present one at full strength", async () => {
    const html = await render(day);
    expect(rowClass(html, "sync_tick_steady")).toContain("text-muted-foreground/50");
    expect(rowClass(html, "day_plays")).not.toContain("text-muted-foreground/50");
  });

  it("the reserved block dims the absent row and leaves the present one muted, not dimmed", async () => {
    const html = await render(day);
    expect(rowClass(html, "_residual")).toContain("text-muted-foreground/50");
    const present = rowClass(html, "_platform_total");
    expect(present).toContain("text-muted-foreground");
    expect(present).not.toContain("text-muted-foreground/50");
  });
});
