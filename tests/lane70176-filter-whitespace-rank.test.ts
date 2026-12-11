// Lane 70176, finding 70176-1: fuzzyFilter's rank-0 test ("a contiguous match of the whole query
// first", filter.ts:6) compares the name against the trimmed query with its inner whitespace
// as typed (filter.ts:12 and :18), while matching splits on runs of whitespace (:14, and
// adversarial/pure-utils.test.ts "collapses runs of whitespace between tokens"). A query typed
// with two spaces between its words never ranks the exact name first: "old  chinese" lists
// "older chinese parse" above "old chinese". Red at f976f10. Control: one space ranks it first.
import { describe, expect, it } from "vitest";
import { fuzzyFilter } from "@/lib/filter";

const items = [{ n: "older chinese parse" }, { n: "Chinese Old Songs" }, { n: "old chinese" }];
const names = (xs: { n: string }[]) => xs.map((x) => x.n);

describe("70176-1: the whole-query rank collapses inner whitespace as matching does", () => {
  it("a double space between the words still ranks the contiguous name first", () => {
    const out = names(fuzzyFilter(items, "old  chinese", (t) => t.n));
    process.stdout.write(`lane70176 double-space order: ${JSON.stringify(out)}\n`);
    expect(out[0]).toBe("old chinese");
  });

  it("control: a single space ranks it first", () => {
    expect(names(fuzzyFilter(items, "old chinese", (t) => t.n))[0]).toBe("old chinese");
  });
});
