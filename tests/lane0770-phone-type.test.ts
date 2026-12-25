// Lane 0770 (Rem, Dec 24, 2026): text is the same size on a phone as on a laptop. den.css scales the
// signed-in app's root to 85% under 640px, and every rem text size went with it (text-sm 11.9px on a phone,
// 14px on a laptop). globals.css undoes that for the reading sizes, xs to lg. Known answers in px, computed
// from the two stylesheets and Tailwind's own theme, so a change to the 85%, to a breakpoint or to a size
// alone turns this red.
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { buttonVariants } from "@/components/ui/button";

const ROOT = path.resolve(__dirname, "..");
const read = (p: string) => readFileSync(path.join(ROOT, p), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
const den = read("src/app/(app)/den.css");
const globals = read("src/app/globals.css");
const theme = read("node_modules/tailwindcss/theme.css");

const phoneRoot = () => {
  const m = den.match(/@media \(max-width: (\S+?)px\) \{\s*html(?::has\(#den-root\))? \{\s*font-size: (\d+)%;/)!;
  return { width: m[1], px: (16 * Number(m[2])) / 100 };
};
/** A Tailwind size on a phone in the app, in px: globals.css's value when it sets one, else the theme's. */
const onPhone = (size: string) => {
  const { width, px } = phoneRoot();
  const at = globals.indexOf(`@media (max-width: ${width}px) {\n  html:has(#den-root) {`);
  const block = at < 0 ? "" : globals.slice(at, globals.indexOf("}", at));
  const own = block.match(new RegExp(`--text-${size}: calc\\(([\\d.]+)rem / ([\\d.]+)\\);`));
  return own ? (Number(own[1]) / Number(own[2])) * px : onLaptop(size) * (px / 16);
};
const onLaptop = (size: string) => Number(theme.match(new RegExp(`--text-${size}: ([\\d.]+)rem;`))![1]) * 16;

describe("text sizes on a phone", () => {
  it.each([
    ["xs", 12],
    ["sm", 14],
    ["base", 16],
    ["lg", 18],
  ])("text-%s is %dpx on a phone and on a laptop", (size, px) => {
    expect(onLaptop(size)).toBe(px);
    expect(onPhone(size)).toBeCloseTo(px, 5);
  });
  it("a day card's count and a page title stay a step smaller on a phone", () => {
    // At 20px "14,030 plays" is 99px wide in the All time card's 84px (measured at 360 and 390 px).
    expect([onLaptop("xl"), onLaptop("2xl")]).toEqual([20, 24]);
    expect(onPhone("xl")).toBeCloseTo(17, 5);
    expect(onPhone("2xl")).toBeCloseTo(20.4, 5);
  });
  it("text with no size class is 16px too, not the root's 13.6px", () => {
    expect(globals).toMatch(/html:has\(#den-root\) body \{\s*font-size: var\(--text-base\);/);
  });
  it("a toast is 13px on both", () => {
    const toast = (re: RegExp) => Number(globals.match(re)![1]);
    const own = toast(/\n\[data-sonner-toaster\] \[data-sonner-toast\]\.cn-toast \{[^}]*font-size: ([\d.]+)rem;/);
    const phone = toast(/html:has\(#den-root\) \[data-sonner-toaster\] \[data-sonner-toast\]\.cn-toast \{\s*font-size: calc\(([\d.]+)rem \/ 0\.85\);/);
    expect([own * 16, (phone / 0.85) * phoneRoot().px]).toEqual([13, expect.closeTo(13, 5)]);
  });
  it("a page outside the app opened from inside it is back at 100%, though den.css is still loaded", () => {
    const { width } = phoneRoot();
    const block = globals.slice(globals.indexOf(`@media (max-width: ${width}px) {\n  html:has(#den-root) {`));
    expect(block.slice(0, block.indexOf("\n}"))).toMatch(/html:not\(:has\(#den-root\)\) \{\s*font-size: 100%;/);
  });
  it("a small button is 12.8px on both: px on the phone, its rem twin from sm up", () => {
    const cls = buttonVariants({ size: "sm" }).split(" ");
    expect(cls).toEqual(expect.arrayContaining(["text-[12.8px]", "sm:text-[0.8rem]"]));
    expect(cls).not.toContain("text-[0.8rem]");
    expect(0.8 * 16).toBeCloseTo(12.8, 5);
  });
});
