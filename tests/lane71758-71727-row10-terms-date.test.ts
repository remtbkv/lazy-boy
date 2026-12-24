// Lane 71758 (continued by 71830), lane 71727 row 10 (Rem's brief, 4:55 AM): /privacy's text changed
// (the row 1, 2, 3, 5 and 11 wording) and the page promises "If this policy changes, the date at the
// top changes with it", so terms.ts moves to the day converge/final moved, Dec 20, 2026. The deploy
// lane (71774) moves it again if the deploy lands on a later day. The two constants agree.
import { describe, expect, it } from "vitest";
import { TERMS_DATE, TERMS_VERSION } from "@/lib/terms";

describe("71727 row 10: the policy's date", () => {
  it("is the day of the last /privacy change", () => {
    expect(TERMS_VERSION).toBe("2026-12-23"); // lane 72724 moved it (Rem's review of /privacy and /terms)
  });
  it("TERMS_DATE is TERMS_VERSION's long form", () => {
    const long = new Date(`${TERMS_VERSION}T12:00:00Z`).toLocaleDateString("en-US", { month: "long", day: "numeric", year: "numeric", timeZone: "UTC" });
    expect(TERMS_DATE).toBe(long);
  });
});
