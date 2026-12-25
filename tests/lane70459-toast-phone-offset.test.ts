// Lane 70459, finding 70459-4. src/app/layout.tsx:50-53 says the toasts sit "just above the bottom
// search pill ... so it lands in the same spot on every page" and passed `offset="6rem"`
// (since lane 70810 `{ bottom: "max(6rem, calc(env(safe-area-inset-bottom) + 72px))" }`). Sonner
// 2.0.7 applies `offset` only above 600px: its own stylesheet puts a bottom toaster at
// `var(--mobile-offset-bottom)` under `max-width:600px`, and with no `mobileOffset` prop that is
// MOBILE_VIEWPORT_OFFSET, 16px. The phone pill (search-island.tsx) sits at 0.75rem plus the safe
// area and is 48px tall below `sm` (h-10 from sm up), so a phone toast at 16px covers it, as AUDIT_v2.md's "Toasts on
// the pill" capture saw and COMMON.md:233 ("Toasts never cover the search control") forbids.
// Red at e8c51d7; green once the layout passes a phone offset that clears the pill.
//
// Lane 70593, findings 70549-1 and 70549-2. den.css sets `html { font-size: 85% }` under 640px on
// every (app) page, so a rem offset shrinks with the root (6.5rem was 88.4px) while the pill's
// h-[48px] does not: its top is the safe area + 0.75 x 13.6 + 48 = 58.2px. The bound reads the px
// form `calc(env(safe-area-inset-bottom) + Npx)`. And a string mobileOffset sets all four of
// sonner's mobile sides (assignOffset sends it to assignAll), which insets each phone toast on the
// left and right too, so the Toaster passes an object with the bottom side only.
// Red at da953a59; green once the layout passes the bottom-only px form above the pill.
import { readFileSync } from "node:fs";
import path from "node:path";
import { createElement, isValidElement, type ReactElement, type ReactNode } from "react";
import { describe, expect, it, vi } from "vitest";

vi.mock("next/font/google", () => ({ Figtree: () => ({ variable: "" }), Geist_Mono: () => ({ variable: "" }) }));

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
// The px above the safe area in `calc(env(safe-area-inset-bottom) + Npx)`; NaN for any other form.
const pxAboveInset = (v: unknown) => {
  const m = String(v).match(/^calc\(env\(safe-area-inset-bottom\) \+ ([\d.]+)px\)$/);
  return m ? Number(m[1]) : NaN;
};
// den.css's phone root, 85% of 16px.
const PHONE_REM_PX = 16 * 0.85;
async function toasterMobileOffset(): Promise<unknown> {
  const { default: RootLayout } = await import("@/app/layout");
  const { Toaster } = await import("@/components/ui/sonner");
  const toaster = walk(RootLayout({ children: createElement("p") })).find((e) => e.type === Toaster);
  return toaster?.props.mobileOffset;
}

describe("70459-4 the toast clears the search pill on a phone too", () => {
  it("premise: sonner places a bottom toaster at --mobile-offset-bottom under 600px, 16px by default", () => {
    const dist = readFileSync(path.join(ROOT, "node_modules/sonner/dist/index.mjs"), "utf8");
    expect(dist).toContain("MOBILE_VIEWPORT_OFFSET = '16px'");
    const phone = dist.slice(dist.indexOf("max-width:600px"));
    expect(phone).toContain("[data-sonner-toaster][data-y-position=bottom]{bottom:var(--mobile-offset-bottom)}");
  });

  it("premise: the phone pill's top edge is 0.75rem + 48px above the bottom, before the safe area", () => {
    const island = readFileSync(path.join(ROOT, "src/app/(app)/search-island.tsx"), "utf8");
    expect(island).toContain("bottom-[calc(env(safe-area-inset-bottom)+0.75rem)]");
    // The desktop height moved from sm:h-10 to the pill unit (Rem, Dec 22: a bigger pill); the
    // phone's h-[48px], the one this premise is about, is unchanged.
    expect(island).toMatch(/\bh-\[48px\][^"]*\bsm:h-\[calc\(2\.75\*var\(--pill-u\)\)\]/);
  });

  it("premise: den.css runs the (app) pages at an 85% root under 640px", () => {
    const den = readFileSync(path.join(ROOT, "src/app/(app)/den.css"), "utf8");
    expect(den).toMatch(/@media \(max-width: 639\.98px\) \{\s*html \{\s*font-size: 85%;/);
  });

  it("premise: a string offset sets every side, an object only the sides it names", () => {
    const dist = readFileSync(path.join(ROOT, "node_modules/sonner/dist/index.mjs"), "utf8");
    expect(dist).toMatch(/typeof offset === 'number' \|\| typeof offset === 'string'\) \{\s*assignAll\(offset\);/);
    const phone = dist.slice(dist.indexOf("max-width:600px"));
    expect(phone).toContain("width:calc(100% - var(--mobile-offset-left) * 2)");
  });

  it("the root layout gives the Toaster a phone offset above the pill, in px plus the safe area", async () => {
    const mobile = await toasterMobileOffset();
    const bottom = typeof mobile === "object" && mobile !== null ? (mobile as { bottom?: unknown }).bottom : mobile;
    expect(bottom, "mobileOffset (sonner's default is 16px, under the pill)").toBeDefined();
    // Above the pill's top at the 85% root: 0.75rem (10.2px) + 48px = 58.2px over the safe area.
    expect(pxAboveInset(bottom), String(bottom)).toBeGreaterThan(0.75 * PHONE_REM_PX + 48);
  });

  it("the Toaster's mobileOffset sets no left or right, so phone toasts keep sonner's 16px sides", async () => {
    const mobile = await toasterMobileOffset();
    expect(typeof mobile, "a string mobileOffset sets all four sides").toBe("object");
    expect(mobile).not.toBeNull();
    expect(Object.keys(mobile as object)).not.toContain("left");
    expect(Object.keys(mobile as object)).not.toContain("right");
  });
});
