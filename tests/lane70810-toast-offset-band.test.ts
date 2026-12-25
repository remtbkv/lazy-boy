// Lane 70810, finding 70735-4. Sonner applies `mobileOffset` only under `max-width:600px`, but
// den.css's 85% root and the phone search pill (h-[48px] at 0.75rem plus the safe area, up to `sm`)
// hold until 640px. Between 601 and 639px the toast sat at the desktop `offset="6rem"`: 81.6px at
// the 85% root, against the pill's top at the safe area + 0.75 x 13.6 + 48 = 58.2px, so a safe-area
// inset over 23.4px put the toast on the pill (COMMON.md:233 "Toasts never cover the search control").
// The desktop offset's bottom is now the larger of 6rem and the phone's px-over-the-inset form, so it
// clears the pill in that band and stays 96px from 640px up with no inset.
// Red at 14a639ac (`offset="6rem"`); green once the desktop bottom is `max(6rem, calc(env(...) + Npx))`.
//
// No DOM: the root layout is called as a function and its element tree is read (lane 70459's style).
import { readFileSync } from "node:fs";
import path from "node:path";
import { createElement, isValidElement, type ReactElement, type ReactNode } from "react";
import { describe, expect, it, vi } from "vitest";

vi.mock("next/font/google", () => ({ Figtree: () => ({ variable: "" }), Geist_Mono: () => ({ variable: "" }) }));
vi.mock("next-themes", () => ({ useTheme: () => ({}) }));

const ROOT = path.resolve(__dirname, "..");
type El = ReactElement<Record<string, unknown>>;
function walk(node: ReactNode, out: El[] = []): El[] {
  if (Array.isArray(node)) node.forEach((n) => walk(n, out));
  else if (isValidElement(node)) {
    out.push(node as El);
    walk((node as El).props.children as ReactNode, out);
  }
  return out;
}
// `max(Arem, calc(env(safe-area-inset-bottom) + Npx))` as { rem: A, px: N }; null for any other form.
const parseBottom = (v: unknown) => {
  const m = String(v).match(/^max\(([\d.]+)rem, calc\(env\(safe-area-inset-bottom\) \+ ([\d.]+)px\)\)$/);
  return m ? { rem: Number(m[1]), px: Number(m[2]) } : null;
};
// den.css's phone root, 85% of 16px, which holds below 640px.
const PHONE_REM_PX = 16 * 0.85;
// The phone pill's top over the safe area at that root: 0.75rem + 48px = 58.2px.
const PILL_TOP_OVER_INSET = 0.75 * PHONE_REM_PX + 48;

async function toasterOffset(): Promise<unknown> {
  const { default: RootLayout } = await import("@/app/layout");
  const { Toaster } = await import("@/components/ui/sonner");
  const toaster = walk(RootLayout({ children: createElement("p") })).find((e) => e.type === Toaster);
  return toaster?.props.offset;
}

describe("70735-4 the toast clears the search pill between 601 and 639px", () => {
  it("premise: sonner switches to mobileOffset only at 600px and below, and reads only --offset-bottom for bottom-center above", () => {
    const dist = readFileSync(path.join(ROOT, "node_modules/sonner/dist/index.mjs"), "utf8");
    expect(dist).toContain("@media (max-width:600px)");
    const desktop = dist.slice(0, dist.indexOf("@media (max-width:600px)"));
    expect(desktop).toContain("[data-sonner-toaster][data-x-position=center]{left:50%;transform:translateX(-50%)}");
    expect(desktop).toContain("[data-sonner-toaster][data-y-position=bottom]{bottom:var(--offset-bottom)}");
  });

  it("premise: an object offset sets each side it does not name to sonner's default", () => {
    const dist = readFileSync(path.join(ROOT, "node_modules/sonner/dist/index.mjs"), "utf8");
    expect(dist).toMatch(/if \(offset\[key\] === undefined\) \{\s*styles\[`\$\{prefix\}-\$\{key\}`\] = defaultValue;/);
  });

  it("premise: the 85% root and the phone pill hold until 640px", () => {
    const den = readFileSync(path.join(ROOT, "src/app/(app)/den.css"), "utf8");
    expect(den).toMatch(/@media \(max-width: 639\.98px\) \{\s*html \{\s*font-size: 85%;/);
    const island = readFileSync(path.join(ROOT, "src/app/(app)/search-island.tsx"), "utf8");
    expect(island).toContain("bottom-[calc(env(safe-area-inset-bottom)+0.75rem)] z-30 sm:bottom-5");
    expect(island).toMatch(/\bh-\[48px\][^"]*\bsm:h-\[calc\(2\.75\*var\(--pill-u\)\)\]/);
  });

  it("the desktop offset's bottom covers the safe area plus the pill, and is at least 6rem with no inset", async () => {
    const offset = await toasterOffset();
    expect(typeof offset, `offset=${JSON.stringify(offset)}: a string sets the bottom to 6rem at any inset`).toBe("object");
    const bottom = parseBottom((offset as { bottom?: unknown }).bottom);
    expect(bottom, String((offset as { bottom?: unknown }).bottom)).not.toBeNull();
    // 601-639px: the px over the inset clears the pill's top at any inset.
    expect(bottom!.px).toBeGreaterThan(PILL_TOP_OVER_INSET);
    // From 640px up with no inset: max(6rem, 0 + Npx) is 96px, as `offset="6rem"` was.
    expect(bottom!.rem).toBe(6);
    expect(bottom!.px).toBeLessThanOrEqual(96);
  });

  it("the desktop offset names the bottom only, the one side sonner reads for a bottom-center toast", async () => {
    const offset = await toasterOffset();
    expect(Object.keys((offset ?? {}) as object)).toEqual(["bottom"]);
  });
});
