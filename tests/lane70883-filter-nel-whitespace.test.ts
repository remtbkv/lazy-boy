// Lane 70883, finding 70883-1: fuzzyFilter does not treat U+0085 NEXT LINE, a Unicode
// White_Space character, as whitespace. filter.ts:4 promises "Each whitespace-separated token
// must appear somewhere in the name" and :6 "a contiguous match of the whole query first";
// :12 `query.trim()`, :14 `q.split(/\s+/)` and :19 `n.replace(/\s+/g, " ")` at 27076d25^ used JS's trim
// and \s, which leave U+0085 out. Shrunk cases from tests/lane70883-props.test.ts (P4c, P4d),
// seeds 1, 70883 and 20261213.
import { describe, expect, it } from "vitest";
import { fuzzyFilter } from "@/lib/filter";

const NEL = "\u0085";
const ids = (names: string[], q: string) =>
  fuzzyFilter(names.map((name, id) => ({ id, name })), q, (t) => t.name).map((t) => t.id);

describe("fuzzyFilter treats U+0085 as whitespace (70883-1)", () => {
  it("a NEL between query words separates tokens: 'old<NEL>chinese' finds 'older chinese parse'", () => {
    expect(ids(["older chinese parse"], `old${NEL}chinese`)).toEqual([0]);
  });

  it("a query of NEL alone is empty and lists every item (P4c shrunk, seeds 1, 70883, 20261213)", () => {
    expect(ids([""], NEL)).toEqual([0]);
  });

  it("a name holding the whole query across a NEL ranks first (P4d shrunk, seed 70883)", () => {
    expect(ids(["I", `i${NEL}i`], "i i")).toEqual([1, 0]);
  });

  it("the header's own example: 'old<NEL>chinese' ranks above 'older chinese parse' for 'old chinese'", () => {
    expect(ids(["older chinese parse", `old${NEL}chinese`], "old chinese")).toEqual([1, 0]);
  });

  // Lane 70956: pins the trim. The split alone already drops a NEL-only query to no tokens, which
  // keeps every item in a new array; only the trim reaches :18's early return of the input itself.
  it("a query of NEL alone takes the empty-query return: the input array itself", () => {
    const items = [{ name: "a" }];
    expect(fuzzyFilter(items, ` ${NEL}`, (t) => t.name)).toBe(items);
  });
});
