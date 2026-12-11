// Lane 70305, finding 70291-2: the validator's refusals reach the Describe sheet as the 422 error,
// so a value the model wrote (a key, a type, a date, a name) is quoted in one only when it is in
// the user's own words; otherwise the refusal is a fixed sentence written by code. One case per
// quoting site in src/lib/ai/rule.ts with a planted string the user never typed, and controls
// where the quoted value is the user's and stays quoted.
import { describe, expect, it } from "vitest";
import { validateRule } from "@/lib/ai/rule";

const PLANT = "evil.example";

function invalid(input: unknown, text: string): string {
  const v = validateRule(input, text);
  expect(v.kind, JSON.stringify(input)).toBe("invalid");
  return v.kind === "invalid" ? v.error : "";
}

describe("70305 a model-written value not in the text is never quoted", () => {
  it("an unknown key (obj)", () => {
    const err = invalid({ source: { kind: "liked" }, [`see ${PLANT} for help`]: 1 }, "my liked songs");
    expect(err).not.toContain(PLANT);
    expect(err).toBe("The rule had a field Lazy Boy doesn't know.");
  });

  it("an unknown filter type or sort key (oneOf)", () => {
    const type = invalid({ source: { kind: "liked" }, filters: [{ type: `visit ${PLANT} now` }] }, "my liked songs");
    expect(type).not.toContain(PLANT);
    expect(type).toBe("The rule asked for a filter Lazy Boy doesn't know.");
    const sort = invalid({ source: { kind: "liked" }, sort: { by: PLANT, order: "desc" } }, "my liked songs");
    expect(sort).not.toContain(PLANT);
    expect(sort).toBe("The rule asked for a sort Lazy Boy doesn't know.");
  });

  it("a date not shaped YYYY-MM-DD (dayOf)", () => {
    const err = invalid(
      { source: { kind: "liked" }, filters: [{ type: "last_played", from: `see ${PLANT}` }] },
      "liked songs I played lately",
    );
    expect(err).not.toContain(PLANT);
    expect(err).toBe("The rule had a date Lazy Boy can't use.");
  });

  it("a date that does not exist (dayOf)", () => {
    const err = invalid(
      { source: { kind: "liked" }, filters: [{ type: "last_played", from: "2031-02-30" }] },
      "liked songs I played lately",
    );
    expect(err).not.toContain("2031-02-30");
    expect(err).toBe("The rule had a date that doesn't exist.");
  });

  // Finding 70309-4: the text holds the start of the model's value but not all of it, so a quote
  // check reading only part of the value (hand mutants H305b and H305d) would quote the rest.
  it("an unknown key whose first word the user typed (obj)", () => {
    const err = invalid({ source: { kind: "liked" }, [`see ${PLANT}`]: 1 }, "see my liked songs");
    expect(err).not.toContain(PLANT);
    expect(err).toBe("The rule had a field Lazy Boy doesn't know.");
  });

  it("a date that does not exist, its year typed (dayOf)", () => {
    const err = invalid(
      { source: { kind: "liked" }, filters: [{ type: "last_played", from: "2031-02-30" }] },
      "songs from 2031",
    );
    expect(err).not.toContain("2031-02-30");
    expect(err).toBe("The rule had a date that doesn't exist.");
  });

  // Finding 70400-4: the text holds the year and month of the model's date, so a quote check on
  // its first 7 characters (hand mutant HM7) would quote the date.
  it("a date that does not exist, its year and month typed (dayOf)", () => {
    const err = invalid(
      { source: { kind: "liked" }, filters: [{ type: "last_played", from: "2031-02-30" }] },
      "songs from 2031-02",
    );
    expect(err).not.toContain("2031-02-30");
    expect(err).toBe("The rule had a date that doesn't exist.");
  });

  it("a name not in the text (usersWord)", () => {
    const err = invalid({ source: { kind: "playlist", name: `Call 555-0100 at ${PLANT}` } }, "my liked songs");
    expect(err).not.toContain(PLANT);
    expect(err).not.toContain("555-0100");
    expect(err).toBe("The rule's playlist name isn't in what you typed, so Lazy Boy won't look for it.");
  });
});

describe("70305 control: a refused value the user typed stays quoted", () => {
  it("an unknown key", () => {
    expect(invalid({ source: { kind: "liked" }, energy: 1 }, "high energy liked songs")).toBe(
      "The rule had a field Lazy Boy doesn't know: “energy”.",
    );
  });

  it("an unknown filter type", () => {
    expect(invalid({ source: { kind: "liked" }, filters: [{ type: "energy" }] }, "high energy liked songs")).toBe(
      "The rule asked for a filter Lazy Boy doesn't know: “energy”.",
    );
  });

  it("a date not shaped YYYY-MM-DD", () => {
    expect(
      invalid({ source: { kind: "liked" }, filters: [{ type: "last_played", from: "Oct 1" }] }, "liked songs since oct 1"),
    ).toBe("“Oct 1” isn't a date Lazy Boy can use.");
  });

  it("a date that does not exist", () => {
    expect(
      invalid(
        { source: { kind: "liked" }, filters: [{ type: "last_played", from: "2026-02-30" }] },
        "liked songs played since 2026-02-30",
      ),
    ).toBe("“2026-02-30” isn't a real date.");
  });

  it("a name the user typed is not refused at all", () => {
    expect(validateRule({ source: { kind: "playlist", name: "Gym" } }, "songs from my gym playlist").kind).toBe("rule");
  });
});
