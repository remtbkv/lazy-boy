// Lane 70804 (hand mutants over the day-strip refresh): den-home.tsx sets the strip after a
// refresh with `setDaily((cur) => keepOlderCards(strip, cur));` and its comment says "`cur`, not
// `daily`, so an extend that landed while this refresh was in flight keeps its cards too".
// Lane 8575's source check (`/setDaily\(\(cur\) => keepOlderCards\(/`) still matches
// `(cur) => keepOlderCards(strip, daily)`, which passes the full suite and drops the cards a
// "Show more days" put up while the refresh was in flight. The repo has no test DOM, so this pins
// the call's arguments in the source, the same way lane 8575's last case does.
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

describe("70804: the refresh merges into the strip the setter holds", () => {
  it("keepOlderCards takes the setter's `cur` as the held strip", () => {
    const src = fs.readFileSync(path.resolve(__dirname, "..", "src/app/(app)/home/den-home.tsx"), "utf8");
    expect(src).toMatch(/setDaily\(\(cur\) => keepOlderCards\(strip, cur[,)]/);
  });
});
