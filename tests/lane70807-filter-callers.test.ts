// Lane 70807: src/lib/filter.ts's header names the callers of fuzzyFilter. Read-only scan of src/.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const walk = (d: string): string[] =>
  readdirSync(d).flatMap((f) => {
    const p = join(d, f);
    return statSync(p).isDirectory() ? walk(p) : /\.tsx?$/.test(p) ? [p] : [];
  });

describe("70807: fuzzyFilter's header comment names its callers", () => {
  it("the one caller is the playlists grid, and the header names no other", () => {
    const callers = walk("src")
      .filter((p) => p !== join("src", "lib", "filter.ts"))
      .filter((p) => /fuzzyFilter\(/.test(readFileSync(p, "utf8")))
      .sort();
    expect(callers).toEqual([join("src", "app", "(app)", "playlists", "playlists-grid.tsx")]);
    const header = readFileSync("src/lib/filter.ts", "utf8").split("export function")[0];
    expect(header).not.toMatch(/merge panel/);
    expect(header).toMatch(/its one caller is the playlists grid/);
  });
});
