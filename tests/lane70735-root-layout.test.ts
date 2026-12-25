// Lane 70735 (hand mutants over src/app/layout.tsx after 61c9a27e and b99297fa). Lane 70459's
// tests pin the title, icon, dark/select-none, the page, the canonicalizer's target and the
// Toaster's position, offset and a phone offset ABOVE the pill. These mutants still passed every
// test that reads the file: an empty description (M1), `lang=""` (R1), the canonicalizer moved
// after the page (R5), the html/body classes the auth pages' centering rests on (R2-R4), and a
// phone offset of `+ 172px`, which floats phone toasts 113.8px over the pill (T10).
// Each case names the mutants it fails on (REPORT.md in the lane's scratch folder).
//
// No DOM: the root layout is called as a function and its element tree is read (lane 70459's
// style). No store, fetch or Spotify.
import { readFileSync } from "node:fs";
import path from "node:path";
import { createElement, isValidElement, type ReactElement, type ReactNode } from "react";
import { describe, expect, it, vi } from "vitest";
import { copy } from "./copy-text";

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
const classes = (e: El | undefined) => String(e?.props.className).split(/\s+/);

const mod = await import("@/app/layout");
const { Toaster } = await import("@/components/ui/sonner");
const page = createElement("p", { id: "page-70735" });
const tree = walk(mod.default({ children: page }));
const of = (type: unknown) => tree.find((e) => e.type === type);

describe("70735 the root layout", () => {
  it("describes the app and declares English (mutants M1, R1)", () => {
    expect(mod.metadata.description).toBe(copy("SH2"));
    expect(of("html")?.props.lang).toBe("en");
  });

  it("runs the host canonicalizer before the page renders (mutant R5)", () => {
    // layout.tsx: "Canonicalize the host to the loopback IP before anything renders."
    const kids = ([] as ReactNode[]).concat(of("body")?.props.children as ReactNode).filter(isValidElement) as El[];
    expect(kids[0]?.type).toBe("script");
    expect(kids.indexOf(page as El)).toBeGreaterThan(0);
  });

  it("keeps the full-height column the auth pages center in (mutants R2, R3, R4)", () => {
    // (auth)/login, reconnect and signed-out center their card with `<main className="flex flex-1 ...">`,
    // which needs a full-height flex column under an h-full <html>.
    expect(classes(of("html"))).toEqual(expect.arrayContaining(["h-full", "antialiased"]));
    expect(classes(of("body"))).toEqual(expect.arrayContaining(["flex", "min-h-full", "flex-col"]));
  });
});

describe("70735 the phone toast sits just above the pill, not higher than the desktop one", () => {
  it("its gap over the phone pill is no larger than the desktop gap (mutant T10)", () => {
    // layout.tsx: "sitting just above the bottom search pill ... with a small gap, so it lands in
    // the same spot on every page". Desktop: offset 6rem (96px) over the pill's sm:bottom-5 +
    // desktop height, 2.75 pill units (den.css --pill-u, 16px on a 13" laptop: 20 + 44 = 64px; it
    // was sm:h-10, 40px, until Rem asked for a bigger pill on Dec 22), a 32px gap. The pill unit
    // grows slower than the root on big screens, and the 6rem offset grows with the root, so the
    // gap only widens there. Phone: the px over the inset, over 0.75rem at den.css's 85% root
    // (10.2px) + 48px = 58.2px.
    const island = readFileSync(path.join(ROOT, "src/app/(app)/search-island.tsx"), "utf8");
    expect(island).toContain("sm:bottom-5");
    expect(island).toMatch(/\bh-\[48px\][^"]*\bsm:h-\[calc\(2\.75\*var\(--pill-u\)\)\]/);
    const props = of(Toaster)?.props as { offset: { bottom: string }; mobileOffset: { bottom: string } };
    // The desktop bottom is max(6rem, the phone form) since lane 70810: 6rem with no inset.
    const rem = props.offset.bottom.match(/^max\(([\d.]+)rem, /);
    expect(rem, props.offset.bottom).not.toBeNull();
    const desktopGap = Number(rem![1]) * 16 - (20 + 2.75 * 16);
    const m = props.mobileOffset.bottom.match(/^calc\(env\(safe-area-inset-bottom\) \+ ([\d.]+)px\)$/);
    expect(m, props.mobileOffset.bottom).not.toBeNull();
    const phoneGap = Number(m![1]) - (0.75 * 16 * 0.85 + 48);
    expect(phoneGap).toBeGreaterThan(0);
    expect(phoneGap).toBeLessThanOrEqual(desktopGap);
  });
});
