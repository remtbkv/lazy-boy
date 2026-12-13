// Lane 70807 (hand mutants over fuzzyFilter since dd344f26): known answers no test held at d617d3e9.
// Each case passes at d617d3e9 and fails on the mutant named in its title (the lane's REPORT.md).
import { describe, expect, it } from "vitest";
import { fuzzyFilter } from "@/lib/filter";

const names = (xs: { n: string }[]) => xs.map((x) => x.n);
const byN = (x: { n: string }) => x.n;

describe("70807: rank 0 is the whole query anywhere in the name", () => {
  it("A1: the whole query mid-name, with words after it, ranks above a first-token prefix", () => {
    const items = [{ n: "older chinese parse" }, { n: "my old chinese pop" }];
    expect(names(fuzzyFilter(items, "old chinese", byN))).toEqual(["my old chinese pop", "older chinese parse"]);
  });

  it("A7: a thin space (U+2009) or a narrow no-break space (U+202F) in the name counts as a space", () => {
    const thin = [{ n: "older chinese parse" }, { n: "old\u2009chinese" }];
    expect(names(fuzzyFilter(thin, "old chinese", byN))).toEqual(["old\u2009chinese", "older chinese parse"]);
    const narrow = [{ n: "older chinese parse" }, { n: "old\u202fchinese" }];
    expect(names(fuzzyFilter(narrow, "old chinese", byN))).toEqual(["old\u202fchinese", "older chinese parse"]);
  });
});

describe("70807: query whitespace", () => {
  it("A6: a no-break space (U+00A0) between the query's words splits them like a space", () => {
    const items = [{ n: "older chinese parse" }, { n: "Chinese Old Songs" }, { n: "old chinese" }, { n: "jazz" }];
    expect(names(fuzzyFilter(items, "old\u00a0chinese", byN))).toEqual([
      "old chinese",
      "older chinese parse",
      "Chinese Old Songs",
    ]);
  });
});

describe("70807: every token must appear", () => {
  it("B1: a three-word query does not match a name holding only its first two words", () => {
    const items = [{ n: "old chinese rock" }, { n: "old chinese pop" }];
    expect(names(fuzzyFilter(items, "old chinese pop", byN))).toEqual(["old chinese pop"]);
  });
});

describe("70807: rank compares the folded name", () => {
  it("D1: a traditional name that is the simplified query ranks first", () => {
    const items = [{ n: "再见吧 陌生人" }, { n: "再見 陌生人" }];
    expect(names(fuzzyFilter(items, "再见 陌生人", byN))).toEqual(["再見 陌生人", "再见吧 陌生人"]);
  });

  it("D2: a capitalized name that is the lower-case query ranks first", () => {
    const items = [{ n: "older chinese parse" }, { n: "Old Chinese" }];
    expect(names(fuzzyFilter(items, "old chinese", byN))).toEqual(["Old Chinese", "older chinese parse"]);
  });
});
