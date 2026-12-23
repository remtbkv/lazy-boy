// Lane 8059, finding 8039-1 (rows R4.2 and R4.14 of lane 8039's known-answer audit): the
// generated Han fold table held a 2-cycle (U+82E7 苧 -> U+82CE 苎 and U+82CE 苎 -> U+82E7 苧)
// plus U+85B4 薴 -> 苧, so folding was not idempotent and the two spellings of "ramie" never
// matched each other.
import { describe, expect, it } from "vitest";
import { hanFold } from "@/lib/han-fold";
import { fuzzyFilter } from "@/lib/filter";

const named = (...ns: string[]) => ns.map((name) => ({ name }));
const byName = (x: { name: string }) => x.name;

describe("hanFold known answers", () => {
  it("R4.2 idempotent over every code point of the generated table's ranges", () => {
    const bad: string[] = [];
    const ranges: [number, number][] = [[0x3400, 0x4dbf], [0x4e00, 0x9fff], [0xf900, 0xfaff]];
    for (const [a, b] of ranges) {
      for (let c = a; c <= b; c++) {
        const once = hanFold(String.fromCodePoint(c));
        if (hanFold(once) !== once) bad.push(`U+${c.toString(16)} ${String.fromCodePoint(c)}→${once}→${hanFold(once)}`);
      }
    }
    expect(bad).toEqual([]);
  });
});

describe("fuzzyFilter known answers", () => {
  it("R4.14 a simplified query finds the traditional spelling of the same word (ramie)", () => {
    expect(hanFold("苧麻")).toBe(hanFold("苎麻"));
    expect(fuzzyFilter(named("苧麻"), "苎麻", byName)).toHaveLength(1);
  });
});
