// Lane 71235: src/lib/format.ts's JSDoc examples for dayLabel and exactTimeShort, pinned.
// Finding 71235-1, landed by lane 71260.
// format.ts:73 "\"Today\" / \"Yesterday\", else short month + day (e.g. \"Jun 2\") — no weekday."
// format.ts:56 "Compact exact time without the year, e.g. \"Jun 6, 9:29 AM\"".
// No test held either form at 8164c53b: dayLabel's month "long" or day "2-digit", and
// exactTimeShort's month "numeric", each pass every test that imports format.ts.
// Pure functions: no store, no network. Local dates, so the result is the same in every zone.
import { describe, expect, it } from "vitest";
import { dayLabel, exactTimeShort } from "@/lib/format";

const plain = (s: string) => s.replace(/[\u202f\u00a0]/g, " ");

describe("lane 71235: format.ts JSDoc example forms", () => {
  it("dayLabel renders an older valid key as short month + day, e.g. Jun 2", () => {
    expect(dayLabel("2026-06-02", "2026-12-24")).toBe("Jun 2");
    expect(dayLabel("2024-02-29", "2026-12-24")).toBe("Feb 29");
  });

  it("exactTimeShort renders local 2026-06-06 9:29 AM as Jun 6, 9:29 AM", () => {
    expect(plain(exactTimeShort(new Date(2026, 5, 6, 9, 29).toISOString()))).toBe("Jun 6, 9:29 AM");
  });
});
