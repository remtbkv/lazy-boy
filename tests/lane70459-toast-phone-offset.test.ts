// Lane 70459, finding 70459-4. src/app/layout.tsx:50-53 says the toasts sit "just above the bottom
// search pill ... so it lands in the same spot on every page" and passes `offset="6rem"`. Sonner
// 2.0.7 applies `offset` only above 600px: its own stylesheet puts a bottom toaster at
// `var(--mobile-offset-bottom)` under `max-width:600px`, and with no `mobileOffset` prop that is
// MOBILE_VIEWPORT_OFFSET, 16px. The phone pill (search-island.tsx) sits at 0.75rem plus the safe
// area and is 48px tall below `sm` (h-10 from sm up), so a phone toast at 16px covers it, as AUDIT_v2.md's "Toasts on
// the pill" capture saw and COMMON.md:233 ("Toasts never cover the search control") forbids.
// Red at e8c51d7; green once the layout passes a phone offset that clears the pill.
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
const rem = (v: unknown) => {
  const m = String(v).match(/^([\d.]+)rem$/);
  return m ? Number(m[1]) : String(v).endsWith("px") ? parseFloat(String(v)) / 16 : NaN;
};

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
    expect(island).toMatch(/\bh-\[48px\][^"]*\bsm:h-10\b/);
  });

  it("the root layout gives the Toaster a phone offset above the pill", async () => {
    const { default: RootLayout } = await import("@/app/layout");
    const { Toaster } = await import("@/components/ui/sonner");
    const toaster = walk(RootLayout({ children: createElement("p") })).find((e) => e.type === Toaster);
    const mobile = toaster?.props.mobileOffset;
    const bottom = typeof mobile === "object" && mobile !== null ? (mobile as { bottom?: unknown }).bottom : mobile;
    expect(bottom, "mobileOffset (sonner's default is 16px, under the pill)").toBeDefined();
    // Above the pill's top (0.75rem + 3rem) with room for a notched phone's ~34px safe area.
    expect(rem(bottom)).toBeGreaterThan(0.75 + 3 + 34 / 16);
  });
});
