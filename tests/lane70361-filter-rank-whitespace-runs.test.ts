// Lane 70383 (finding 70361-1, review of 70359): fuzzyFilter's rank 0 collapses every whitespace run in the
// name to one ASCII space before it looks for the query's words joined by one space. A name with a double
// space, a tab, or two double spaces between the searched words ranks first over a name that only starts with
// the first word. Known answers: lane 70361's runs/mut_M0_probe.txt (P1, P2, P6) at main.
import { describe, expect, it } from "vitest";
import { fuzzyFilter } from "@/lib/filter";

const names = (xs: { n: string }[]) => xs.map((x) => x.n);
const byN = (x: { n: string }) => x.n;

describe("70361-1: rank 0 collapses whitespace runs in the name", () => {
  it("double space between the query's words", () => {
    const items = [{ n: "older chinese parse" }, { n: "old  chinese" }];
    const out = names(fuzzyFilter(items, "old chinese", byN));
    process.stdout.write(`lane70361 double-space order: ${JSON.stringify(out)}\n`);
    expect(out).toEqual(["old  chinese", "older chinese parse"]);
  });

  it("tab between the query's words", () => {
    const items = [{ n: "older chinese parse" }, { n: "old\tchinese" }];
    const out = names(fuzzyFilter(items, "old chinese", byN));
    process.stdout.write(`lane70361 tab order: ${JSON.stringify(out)}\n`);
    expect(out).toEqual(["old\tchinese", "older chinese parse"]);
  });

  it("two double-space runs, the second between the query's words", () => {
    const items = [{ n: "older chinese parse" }, { n: "my  old  chinese" }];
    const out = names(fuzzyFilter(items, "old chinese", byN));
    process.stdout.write(`lane70361 two-runs order: ${JSON.stringify(out)}\n`);
    expect(out).toEqual(["my  old  chinese", "older chinese parse"]);
  });
});
