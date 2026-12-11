// Lane 70351 (review of 70346): known answers for the whitespace handling around fuzzyFilter's rank 0 that
// no test held at b567e88 (hand mutants H4, H7, H8 survived the full suite). A tab or an ideographic
// space between query words splits the query like an ASCII space does, and with three words the
// name holding all three contiguously ranks above one holding only the first two.
import { describe, expect, it } from "vitest";
import { fuzzyFilter } from "@/lib/filter";

const names = (xs: { n: string }[]) => xs.map((x) => x.n);
const byN = (x: { n: string }) => x.n;
const items = [{ n: "older chinese parse" }, { n: "Chinese Old Songs" }, { n: "old chinese" }, { n: "jazz" }];

describe("70351: query whitespace other than ASCII space splits words", () => {
  it("a tab between the words", () => {
    expect(names(fuzzyFilter(items, "old\tchinese", byN))).toEqual(["old chinese", "older chinese parse", "Chinese Old Songs"]);
  });

  it("an ideographic space (U+3000) between the words", () => {
    expect(names(fuzzyFilter(items, "old　chinese", byN))).toEqual(["old chinese", "older chinese parse", "Chinese Old Songs"]);
  });

  it("control: one ASCII space", () => {
    expect(names(fuzzyFilter(items, "old chinese", byN))).toEqual(["old chinese", "older chinese parse", "Chinese Old Songs"]);
  });
});

describe("70351: rank 0 holds every word of the query", () => {
  it("three words: the name holding all three contiguously ranks above one holding only the first two", () => {
    const xs = [{ n: "old chinese rock pop" }, { n: "my old chinese pop" }];
    expect(names(fuzzyFilter(xs, "old chinese pop", byN))).toEqual(["my old chinese pop", "old chinese rock pop"]);
  });
});
