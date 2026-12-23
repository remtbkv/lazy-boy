// Lane 70194, finding 70145-3 (lane 70145's audit pinned it by reading; no DOM environment here).
// Pressing the tab you are already on clears that page's search (tab-reset.ts, Rem 2026-08-22).
// chrome.tsx announced the reset from the Link's onClick on `pathname === href` alone, and Next's
// Link runs that onClick before it checks for a modified click (link.js: `onClick(e)`, then
// `isModifiedEvent(e)` -> leave it to the browser). So a Cmd/Ctrl/Shift/Alt-click on Home while on
// /home opened Home in a new tab AND emptied the search in the tab you were on. The decision now
// lives in isTabResetClick (src/lib/tab-reset.ts), the same test chrome.tsx's arrow-key handler
// applies to keys, and both onClicks (the mark and each tab) call it.
//
// Pure function over plain event-shaped objects plus a source check on chrome.tsx's two call
// sites; no DOM library (the test environment is node).
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import * as tabReset from "@/lib/tab-reset";

type Click = { button: number; metaKey: boolean; ctrlKey: boolean; shiftKey: boolean; altKey: boolean; defaultPrevented: boolean };
type Decide = (e: Click, pathname: string, href: string) => boolean;

// Before the fix there is no helper and chrome.tsx's rule is `pathname === href`; standing in for
// it lets this file run at the pre-fix commit with the controls green and the modifier rows red.
const decide: Decide =
  (tabReset as unknown as { isTabResetClick?: Decide }).isTabResetClick ?? ((_e, pathname, href) => pathname === href);

const PLAIN: Click = { button: 0, metaKey: false, ctrlKey: false, shiftKey: false, altKey: false, defaultPrevented: false };

describe("70145-3: the tab reset is announced only on an unmodified primary click", () => {
  it("control: a plain click on the tab you are on announces", () => {
    expect(decide(PLAIN, "/home", "/home")).toBe(true);
    expect(decide(PLAIN, "/playlists", "/playlists")).toBe(true);
  });

  it("control: a plain click on another tab does not (the Link navigates and the page mounts empty)", () => {
    expect(decide(PLAIN, "/home", "/playlists")).toBe(false);
    // /playlists/[id] highlights the Playlists tab but is not its route.
    expect(decide(PLAIN, "/playlists/abc", "/playlists")).toBe(false);
  });

  for (const key of ["metaKey", "ctrlKey", "shiftKey", "altKey"] as const) {
    it(`${key}: a modified click on the tab you are on does not announce`, () => {
      expect(decide({ ...PLAIN, [key]: true }, "/home", "/home"), `[70145-3] ${key}-click on /home announced the reset`).toBe(false);
    });
  }

  it("defaultPrevented: a click something else already handled does not announce", () => {
    expect(decide({ ...PLAIN, defaultPrevented: true }, "/home", "/home"), "[70145-3] defaultPrevented click announced").toBe(false);
  });

  it("a non-primary button does not announce", () => {
    expect(decide({ ...PLAIN, button: 1 }, "/home", "/home"), "[70145-3] middle-button click announced").toBe(false);
  });

  it("chrome.tsx: every announceTabReset call (the mark and each tab) is gated by isTabResetClick", () => {
    const src = readFileSync(path.join(__dirname, "..", "src", "app", "(app)", "chrome.tsx"), "utf8");
    const calls = src.split("\n").filter((l) => /announceTabReset\(/.test(l) && !/^\s*import\b/.test(l));
    expect(calls.length, "chrome.tsx announces from the mark and from the tabs").toBe(2);
    for (const l of calls) expect(l, `[70145-3] ungated announce: ${l.trim()}`).toMatch(/isTabResetClick\(e, pathname, /);
  });

  // Lane 70294, finding 70201-3: the check above takes any third argument, so the mark testing
  // "/playlists" (review 70201's mutant M4) passed while a plain click on the mark on Home stopped
  // clearing Home's search. Pin each call site's route.
  it("chrome.tsx: the mark tests \"/home\" and each tab tests its own t.href", () => {
    const src = readFileSync(path.join(__dirname, "..", "src", "app", "(app)", "chrome.tsx"), "utf8");
    const lines = src.split("\n");
    const mark = lines.filter((l) => l.includes('announceTabReset("home")'));
    const tab = lines.filter((l) => l.includes("announceTabReset(t.key)"));
    expect(mark.length, "chrome.tsx has one mark announce").toBe(1);
    expect(tab.length, "chrome.tsx has one tab announce").toBe(1);
    expect(mark[0], `[70201-3] the mark's route: ${mark[0].trim()}`).toContain('isTabResetClick(e, pathname, "/home")');
    expect(tab[0], `[70201-3] the tab's route: ${tab[0].trim()}`).toContain("isTabResetClick(e, pathname, t.href)");
  });
});
