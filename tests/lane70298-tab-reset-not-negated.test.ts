// Lane 70298 (review of lane 70294, finding 70201-3). The 70194 source checks read chrome.tsx's two
// announce lines with toMatch(/isTabResetClick\(e, pathname, /) and toContain('isTabResetClick(e,
// pathname, "/home")'). Both still pass when the call is negated, `if (!isTabResetClick(...))`: a plain
// click on the mark (or the current tab) would then stop clearing the search, and a Cmd-click would
// clear it. Pin each whole announce statement instead. Landed by lane 70338.
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

describe("70298: chrome.tsx announces a tab reset exactly when isTabResetClick says so", () => {
  const src = readFileSync(path.join(__dirname, "..", "src", "app", "(app)", "chrome.tsx"), "utf8");
  const lines = src.split("\n").map((l) => l.trim());

  it("the mark's statement is the un-negated gate on \"/home\"", () => {
    const mark = lines.filter((l) => l.includes('announceTabReset("home")'));
    expect(mark).toEqual(['if (isTabResetClick(e, pathname, "/home")) announceTabReset("home");']);
  });

  it("each tab's statement is the un-negated gate on its own t.href", () => {
    const tab = lines.filter((l) => l.includes("announceTabReset(t.key)"));
    expect(tab).toEqual(["if (isTabResetClick(e, pathname, t.href)) announceTabReset(t.key);"]);
  });
});
