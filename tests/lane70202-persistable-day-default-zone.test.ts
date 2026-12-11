// Lane 70202, mutant H12: den-home calls persistableDay(day) with no zone (den-home.tsx:378),
// so the default `offsetMin = -new Date(now).getTimezoneOffset()` (home-recovery.ts:123) is the
// one production uses, and every case in home-recovery.test.ts passes the offset explicitly.
// With the sign flipped, a New York evening reads as the next morning and yesterday, a live
// day, is persisted: its pre-harvest copy is pinned for the tab's life (U2). Pure; TZ is set
// for this file's process only (vitest runs each file in its own fork).
import { afterAll, describe, expect, it } from "vitest";
import { persistableDay } from "@/lib/home-recovery";

const savedTz = process.env.TZ;
process.env.TZ = "America/New_York";
afterAll(() => {
  if (savedTz === undefined) delete process.env.TZ;
  else process.env.TZ = savedTz;
});

describe("persistableDay with the browser's own zone", () => {
  it("9 PM in New York on Oct 14: Oct 13 is yesterday and stays live, Oct 12 is frozen", () => {
    const now = Date.parse("2026-10-15T01:00:00Z");
    expect(new Date(now).getTimezoneOffset()).toBe(240);
    expect(persistableDay("2026-10-13", now)).toBe(false);
    expect(persistableDay("2026-10-12", now)).toBe(true);
  });
});
