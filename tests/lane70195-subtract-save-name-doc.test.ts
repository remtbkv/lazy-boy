// Lane 70195: finding 70153-1, ported from lane 70153's node:test doc check. docs/FEATURES.md §10
// (Subtract) must name the saved playlist the way home/dock.tsx's saveDiff builds it: the base,
// the separator, the others joined, cut to the create's clamp. Reads source files only: no store,
// no fetch.
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const root = path.resolve(__dirname, "..");
const read = (p: string) => readFileSync(path.join(root, p), "utf8");
const flat = (s: string) => s.replace(/\s+/g, " ");

/** The flattened text of a FEATURES "### n." section. */
function featureSection(n: number): string {
  const raw = read("docs/FEATURES.md");
  const start = raw.indexOf(`### ${n}.`);
  const end = raw.indexOf("\n### ", start + 4);
  return flat(raw.slice(start, end < 0 ? undefined : end));
}

/** saveDiff's name in dock.tsx, the copy line CP9 filled: [join, clamp], or null when it is not there. */
function saveDiffName(): [string, number] | null {
  const m = read("src/app/(app)/home/dock.tsx").match(
    /const name = compare\("CP9", \{ base: nameOf\(picked\[0\]\), others: others\.map\(nameOf\)\.join\("([^"]*)"\) \}\)\.slice\(0, (\d+)\);/,
  );
  return m && [m[1], Number(m[2])];
}

describe("lane 70195 controls", () => {
  it("dock.tsx builds Subtract's save name from CP9, the base and the others joined, cut by slice", () => {
    expect(saveDiffName()).not.toBeNull();
  });

  it("FEATURES §10 is the Subtract section and names the save", () => {
    const s = featureSection(10);
    expect(s).toContain("Subtract playlists");
    expect(s).toContain("save the unique set as a new playlist named");
  });
});

describe("70153-1: FEATURES §10 names the saved playlist as dock.tsx builds it", () => {
  it("gives the code's line, join and clamp", () => {
    const [join, clamp] = saveDiffName()!;
    const s = featureSection(10);
    expect(s).toContain("named by line CP9 ");
    expect(s).not.toContain('`"A − B − C"`');
    expect(s).toContain(`the subtracted names joined with \`${join}\`), cut to its first ${clamp} characters (the create's clamp)`);
  });
});
