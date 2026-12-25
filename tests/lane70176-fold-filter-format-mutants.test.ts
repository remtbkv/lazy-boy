// Lane 70176 (hand-mutant pass over src/lib/han-fold.ts, src/lib/filter.ts and src/lib/format.ts):
// known answers the existing tests left open. han-fold: a title whose only Han characters are in
// CJK Extension A still folds (䴉 → 鹮), and the table's last pair is in it (龜 → 龟). filter: a
// name holding the whole query mid-name ranks above a name that only starts with the first token,
// a name must hold every word of the query, and a name that starts with the first token ranks above one that holds it mid-name whatever the
// input order. format: one minute of listening reads "1m", and listening time rounds to the
// nearest minute. Each with a control. Pure functions: no store, no network.
import { describe, expect, it } from "vitest";
import { hanFold } from "@/lib/han-fold";
import { fuzzyFilter } from "@/lib/filter";
import { formatListenTime } from "@/lib/format";
import { copy } from "./copy-text";

const names = (xs: { n: string }[]) => xs.map((x) => x.n);
const byN = (x: { n: string }) => x.n;

describe("lane 70176: hanFold table reach", () => {
  it("an Extension A traditional character folds even with no other Han in the string", () => {
    expect(hanFold("䴉")).toBe("鹮");
    expect(hanFold("Ibis 䴉")).toBe("ibis 鹮");
    // control: the same character next to a main-block one
    expect(hanFold("䴉鳥")).toBe("鹮鸟");
  });

  it("the table's last pair folds, and so does its first", () => {
    expect(hanFold("龜")).toBe("龟");
    expect(hanFold("㑳")).toBe("㑇");
  });

  it("Home-style search: a simplified query finds the Extension A title", () => {
    expect(fuzzyFilter([{ n: "朱䴉" }, { n: "other" }], "朱鹮", byN).map((x) => x.n)).toEqual(["朱䴉"]);
  });
});

describe("lane 70176: fuzzyFilter needs every token", () => {
  it("a name holding only one of the query's words is not a match", () => {
    const items = [{ n: "Old Songs" }, { n: "Chinese Pop" }, { n: "old chinese" }];
    expect(names(fuzzyFilter(items, "old chinese", byN))).toEqual(["old chinese"]);
  });
});

describe("lane 70176: fuzzyFilter ranking", () => {
  it("a name holding the whole query mid-name ranks above a first-token prefix match", () => {
    const items = [{ n: "older chinese parse" }, { n: "my old chinese" }];
    expect(names(fuzzyFilter(items, "old chinese", byN))).toEqual(["my old chinese", "older chinese parse"]);
  });

  it("a first-token prefix ranks above a mid-name token, whatever the input order", () => {
    const items = [{ n: "Chinese Old Songs" }, { n: "older chinese parse" }];
    expect(names(fuzzyFilter(items, "old chinese", byN))).toEqual(["older chinese parse", "Chinese Old Songs"]);
    // control: the other input order gives the same ranking
    expect(names(fuzzyFilter([...items].reverse(), "old chinese", byN))).toEqual([
      "older chinese parse",
      "Chinese Old Songs",
    ]);
  });
});

describe("lane 70176: formatListenTime minutes", () => {
  it("one minute reads 1m, not <1m", () => {
    expect(formatListenTime(60_000)).toBe(copy("SH52", { m: 1 }));
    expect(formatListenTime(29_000)).toBe(copy("SH53")); // control
  });

  it("rounds to the nearest minute", () => {
    expect(formatListenTime(150_000)).toBe(copy("SH52", { m: 3 }));
    expect(formatListenTime((60 + 59) * 60_000 + 40_000)).toBe(copy("SH51", { h: 2, m: 0 }));
    expect(formatListenTime(149_000)).toBe(copy("SH52", { m: 2 })); // control
  });
});
