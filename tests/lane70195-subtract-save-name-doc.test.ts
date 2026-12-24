// Lane 70195: finding 70153-1, ported from lane 70153's node:test doc check. docs/FEATURES.md §10
// (Subtract) must name the saved playlist the way home/dock.tsx's saveDiff builds it: the base,
// the separator, the others joined, cut to the create's clamp. Reads source files only: no store,
// no fetch.
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { compare } from "@/lib/copy/compare";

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

/** saveDiff's name in dock.tsx, its separator from the copy line it fills: [separator, join, clamp], or null when it is not there. */
function saveDiffName(): [string, string, number] | null {
  const m = read("src/app/(app)/home/dock.tsx").match(
    /const name = compare\("CP9", \{ base: nameOf\(picked\[0\]\), others: others\.map\(nameOf\)\.join\("([^"]*)"\) \}\)\.slice\(0, (\d+)\);/,
  );
  const sep = compare.entries.CP9.match(/^\{base\} (\S+) \{others\}$/);
  return m && sep ? [sep[1], m[1], Number(m[2])] : null;
}

describe("lane 70195 controls", () => {
  it("dock.tsx builds Subtract's save name as base, separator, the others joined, cut by slice", () => {
    expect(saveDiffName()).not.toBeNull();
  });

  it("FEATURES §10 is the Subtract section and names the save", () => {
    const s = featureSection(10);
    expect(s).toContain("Subtract playlists");
    expect(s).toContain("save the unique set as a new playlist named");
  });
});

describe("70153-1: FEATURES §10 names the saved playlist as dock.tsx builds it", () => {
  it("gives the code's separator, join and clamp", () => {
    const [sep, join, clamp] = saveDiffName()!;
    const s = featureSection(10);
    expect(s).not.toContain('`"A − B − C"`');
    expect(s).toContain(`named \`"A ${sep} B${join}C"\`, cut to its first ${clamp} characters (the create's clamp)`);
  });
});
