// Lane 8334 (finding 7911-2, from audit lane 7911's tests/lane7911-ledger-empty-day.test.ts).
// LedgerDays made a page only for a UTC day that HAS ledger rows and read `days[index + 1]` as
// "the day before this one", so a day with no rows was missing from the pager and the next
// day's "Δ rows" was taken against the day before the gap. The file's header says each row
// carries "the previous day's modeled rows as a delta", and READ_QUOTA.md "Where to look" says
// "the change against the previous day". Renders the real component to markup, as
// tests/lane8181-usage-server-label.test.ts renders /usage. The pager's index is component
// state with no DOM here, so the second describe starts the index at 1 to render the older page.
import { describe, expect, it, vi } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { LedgerRow } from "@/lib/db";

// The page index is LedgerDays' only numeric useState; START_INDEX picks the page rendered.
const start = vi.hoisted(() => ({ index: 0 }));
vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  return {
    ...actual,
    useState: ((init: unknown) =>
      actual.useState(typeof init === "number" ? start.index : init)) as typeof actual.useState,
  };
});

const D = "2026-12-05";
const D1 = "2026-12-04";
const D2 = "2026-12-03";
const D3 = "2026-12-02";

async function render(ledger: LedgerRow[], index = 0) {
  start.index = index;
  const { LedgerDays } = await import("@/app/(app)/usage/ledger-days");
  return renderToStaticMarkup(createElement(LedgerDays, { ledger }));
}

/** What the page shows: its day, its modeled total, the pager, the Δ header's title, and the
 *  day_plays row's five cells as text. */
function page(html: string) {
  const row = html.match(/<tr[^>]*><td[^>]*>day_plays<\/td>([\s\S]*?)<\/tr>/);
  const cells = row
    ? [...row[1].matchAll(/<td[^>]*>([\s\S]*?)<\/td>/g)].map((m) => m[1].replace(/<!-- -->/g, ""))
    : [];
  return {
    day: html.match(/<h2[^>]*>([^<]*)<\/h2>/)?.[1],
    modeled: html.match(/>([\d,]+)(?:<!-- -->)? modeled</)?.[1],
    pager: html.match(/>(\d+)(?:<!-- -->)?\/(?:<!-- -->)?(\d+)<\/span>/)?.slice(1).join("/"),
    title: html.match(/title="(versus [^"]*|no earlier day[^"]*)"/)?.[1],
    dayPlays: cells,
  };
}

const row = (day: string, modeledRows: number, calls = modeledRows / 10): LedgerRow => ({
  day,
  reader: "day_plays",
  calls,
  modeledRows,
});

describe("a UTC day with no ledger rows between two days that have rows", () => {
  const gap = [row(D, 100), row(D2, 40)]; // nothing on D1

  it("is a page, and the newest day's Δ is against it (zero rows), not two days back", async () => {
    const p = page(await render(gap));
    expect(p.day).toBe(D);
    expect(p.pager).toBe("1/3");
    expect(p.title).toBe(`versus ${D1}`);
    expect(p.dayPlays[3]).toBe("+100");
  });

  it("two missing days both become pages", async () => {
    const p = page(await render([row(D, 100), row(D3, 40)]));
    expect(p.pager).toBe("1/4");
    expect(p.title).toBe(`versus ${D1}`);
    expect(p.dayPlays[3]).toBe("+100");
  });

  it("the gap is counted in UTC calendar days across a year end and a US DST change", async () => {
    expect(page(await render([row("2027-01-01", 10), row("2026-12-30", 10)])).title).toBe(
      "versus 2026-12-31",
    );
    const dst = page(await render([row("2027-03-15", 10), row("2027-03-13", 10)]));
    expect(dst.pager).toBe("1/3");
    expect(dst.title).toBe("versus 2027-03-14");
  });
});

describe("the empty day's own page (index 1)", () => {
  it("shows zero rows, and its Δ is against the calendar day before it", async () => {
    const p = page(await render([row(D, 100), row(D2, 40)], 1));
    expect(p.day).toBe(D1);
    expect(p.pager).toBe("2/3");
    expect(p.modeled).toBe("0");
    expect(p.title).toBe(`versus ${D2}`);
    expect(p.dayPlays).toEqual(["0", "0", "—", "−40"]);
  });
});

describe("control: every day in the window has rows", () => {
  const full = [row(D, 100), row(D1, 40), row(D2, 30)];

  it("the newest page is unchanged", async () => {
    const p = page(await render(full));
    expect(p).toEqual({
      day: D,
      modeled: "100",
      pager: "1/3",
      title: `versus ${D1}`,
      dayPlays: ["10", "100", "10.0", "+60"],
    });
  });

  it("the middle page is unchanged", async () => {
    const p = page(await render(full, 1));
    expect(p).toEqual({
      day: D1,
      modeled: "40",
      pager: "2/3",
      title: `versus ${D2}`,
      dayPlays: ["4", "40", "10.0", "+10"],
    });
  });

  it("the oldest page has no earlier day", async () => {
    const p = page(await render(full, 2));
    expect(p.pager).toBe("3/3");
    expect(p.title).toBe("no earlier day in this window");
    expect(p.dayPlays[3]).toBe("—");
  });
});

// Lane 71643 (finding 71361-9): page() reads no button state, so the Older chevron could stay
// enabled on the oldest day (`index > days.length - 1`) and the suite still passed.
/** Whether the pager button with this aria-label renders `disabled`. */
function disabled(html: string, label: string): boolean | undefined {
  const attrs = [...html.matchAll(/<button([^>]*)>/g)]
    .map((m) => m[1])
    .find((a) => a.includes(`aria-label="${label}"`));
  return attrs === undefined ? undefined : /\sdisabled=""/.test(attrs);
}

describe("the chevrons at the ends of the window", () => {
  const full = [row(D, 100), row(D1, 40), row(D2, 30)];

  it("the newest page (index 0) disables Newer day and leaves Older day enabled", async () => {
    const html = await render(full, 0);
    expect(disabled(html, "Newer day")).toBe(true);
    expect(disabled(html, "Older day")).toBe(false);
  });

  it("the middle page (index 1) leaves both enabled", async () => {
    const html = await render(full, 1);
    expect(disabled(html, "Newer day")).toBe(false);
    expect(disabled(html, "Older day")).toBe(false);
  });

  it("the oldest page (index 2, the last) disables Older day and leaves Newer day enabled", async () => {
    const html = await render(full, 2);
    expect(page(html).pager).toBe("3/3");
    expect(disabled(html, "Older day")).toBe(true);
    expect(disabled(html, "Newer day")).toBe(false);
  });
});
