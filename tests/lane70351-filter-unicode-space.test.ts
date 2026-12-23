// Lane 70351 (review of 70346): fuzzyFilter's rank 0 after a48b49e compares the name as stored with the
// query's tokens joined by one ASCII space. A name holding a non-ASCII space (U+3000 from a CJK IME, or
// U+00A0), searched with the same space typed, no longer ranks first. Control: ASCII spaces.
import { describe, expect, it } from "vitest";
import { fuzzyFilter } from "@/lib/filter";

const names = (xs: { n: string }[]) => xs.map((x) => x.n);
const byN = (x: { n: string }) => x.n;

describe("70351: rank 0 when the name and the query share a non-ASCII space", () => {
  it("U+3000 ideographic space in both the name and the query", () => {
    const items = [{ n: "老歌精選" }, { n: "老　歌" }];
    const out = names(fuzzyFilter(items, "老　歌", byN));
    process.stdout.write(`lane70351 u3000 order: ${JSON.stringify(out)}\n`);
    expect(out[0]).toBe("老　歌");
  });

  it("U+00A0 no-break space in both the name and the query", () => {
    const items = [{ n: "older chinese parse" }, { n: "old chinese" }];
    const out = names(fuzzyFilter(items, "old chinese", byN));
    process.stdout.write(`lane70351 nbsp order: ${JSON.stringify(out)}\n`);
    expect(out[0]).toBe("old chinese");
  });

  it("control: ASCII space in both", () => {
    const items = [{ n: "older chinese parse" }, { n: "old chinese" }];
    expect(names(fuzzyFilter(items, "old chinese", byN))[0]).toBe("old chinese");
  });
});
