// Lane 70922 fixed-seed cases for the findings in REPORT.md. Red at HEAD ad948dbe by design.
// Run once per zone: TZ=<zone> LANG=en_US.UTF-8 npx vitest run --root <wt> tests/lane70922-fixed.test.ts
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { dayLabel, exactTime } from "@/lib/format";

const ZONE = process.env.TZ ?? "";
const TODAY = "2026-12-24"; // dayLabel takes the person's today since lane 72783

describe(`lane 70922 fixed cases, TZ=${ZONE}`, () => {
  // 70922-1. format.ts:83 at f18355b5 "Junk in → the raw string out". Seed 70922's first P11 mismatch is
  // "2018-02-31" (-> "Mar 3"). The loop below shrinks it: lower the day while the key still names
  // no date and dayLabel still returns something other than the key. At HEAD ad948dbe it stops at
  // "2018-02-29" (-> "Mar 1"); with a fix nothing fails and the loop is a no-op.
  it("70922-1 dayLabel returns a key that names no calendar date raw (shrunk from seed 70922)", () => {
    const fails = (k: string) => dayLabel(k, TODAY) !== k;
    const [y, mo] = [2018, 2];
    let d = 31;
    const daysIn = new Date(Date.UTC(y, mo, 0)).getUTCDate();
    const key = (dd: number) => `${y}-${String(mo).padStart(2, "0")}-${String(dd).padStart(2, "0")}`;
    if (fails(key(d))) while (d - 1 > daysIn && fails(key(d - 1))) d--;
    const shrunk = key(d);
    console.log(`[70922-1] TZ=${ZONE} seed 70922 case 2018-02-31 -> ${JSON.stringify(dayLabel("2018-02-31", TODAY))}; shrunk ${shrunk} -> ${JSON.stringify(dayLabel(shrunk, TODAY))}`);
    expect(dayLabel("2018-02-29", TODAY)).toBe("2018-02-29");
    expect(dayLabel("2018-02-31", TODAY)).toBe("2018-02-31");
    expect(dayLabel("2026-04-31", TODAY)).toBe("2026-04-31");
  });

  // Lane 70996, finding 70991-1: the row above pins only keys that name no date, so a guard at
  // format.ts:86 that rejects every valid key stays green. Lane 70991's mutant 2 (the round trip
  // compared in UTC) returns these keys raw in a zone east of UTC, e.g. TZ=Asia/Tokyo.
  it("70991-1 dayLabel renders a valid key that is neither today nor yesterday as a date label", () => {
    expect(dayLabel("2026-06-01", TODAY)).not.toBe("2026-06-01");
    expect(dayLabel("2024-02-29", TODAY)).not.toBe("2024-02-29");
  });

  // 70922-2. format.ts:44 at ad948dbe "Exact local timestamp for hover titles, e.g. \"06/01/26, 4:30 PM\"".
  // The example is read from the source, so the test goes green whether the doc or the options change.
  it("70922-2 exactTime renders in the form its JSDoc example shows", () => {
    const src = readFileSync(resolve(process.cwd(), "src/lib/format.ts"), "utf8");
    const m = src.match(/Exact local timestamp for hover titles, e\.g\. "([^"]+)"/);
    expect(m).not.toBeNull();
    const example = m![1];
    const got = exactTime(new Date(2026, 5, 1, 16, 30).toISOString()).replace(/ /g, " ");
    console.log(`[70922-2] TZ=${ZONE} JSDoc example ${JSON.stringify(example)}, exactTime at local 2026-06-01 4:30 PM -> ${JSON.stringify(got)}`);
    expect(got).toBe(example);
  });
});
