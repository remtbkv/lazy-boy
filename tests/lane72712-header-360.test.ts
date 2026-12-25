// Lane 72712: the app header ran about 5 px past a 360 px screen. Measured on the rehearsal build
// (tests/rehearsal/layout-geometry.mjs) with a song playing, the row had no room left at 360 px: the mark gave up
// 0.8 px to fit, and any wider text or control pushed the row out. Below 390 px (24.375rem; GOTCHAS.md: arbitrary
// breakpoints in rem) the row's gaps go from gap-4 to gap-3 and each tab's side padding from px-2.5 to px-2, about
// 17 px back at the phone's 85% root, with the tabs still 44 px tall. 390 px and up are untouched. Lane 72781: the
// Spotify icon joined the row and squeezed the mark (to 23 px at 390, 18 at 360), so the gaps are gap-3 on every phone
// and gap-2 below 390, and the tabs' padding there is px-1.75. The chrome is a
// client component with hooks, so its markup is read as text. Fails on: either narrow-screen class dropped, or
// either one applied from 390 px up.
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const src = fs.readFileSync(path.resolve(__dirname, "../src/app/(app)/chrome.tsx"), "utf8");

describe("72712: the header fits a 360 px screen", () => {
  it("the row's gaps narrow below 390 px only", () => {
    expect(src).toContain('className="mx-auto flex h-16 w-full max-w-5xl items-center gap-3 px-4 max-[24.375rem]:gap-2 sm:gap-6 sm:px-6"');
  });

  it("each tab's side padding narrows below 390 px only, and the tab stays 44 px tall", () => {
    expect(src).toContain('"flex min-h-[44px] items-center rounded-md px-2.5 py-1.5 max-[24.375rem]:px-1.75 text-[15px]');
  });
});
