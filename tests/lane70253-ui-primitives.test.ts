// Lane 70253 (hand mutants over four ui/ primitives edited after the shadcn import). Their callers'
// tests stub them or never render past a closed menu, so a dropdown that dropped the caller's
// className or its 4 px offset, a label that lost its text, a Button whose default variant or
// className merge changed, and a Toaster that dropped the layout's position or the `cn-toast` class
// globals.css styles passed the full npm test. Each case names the mutant it fails on.
//
// The repo has no DOM test environment and Base UI's menu popup renders only when open, inside a
// portal, so the primitives are called as functions and their element trees are read (lane 70234's
// style). ui/checkbox.tsx has no importer in src at a4022cc, so it is left out: no user renders it.
// Real: dropdown-menu.tsx, button.tsx, sonner.tsx, lib/utils.ts (cn), Base UI
// and sonner as element types (next-themes' stub left with the dependency, lane 72712). No store,
// fetch or Spotify.
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { Menu as MenuPrimitive } from "@base-ui/react/menu";


const dd = await import("@/components/ui/dropdown-menu");
const { Button } = await import("@/components/ui/button");
const { Toaster } = await import("@/components/ui/sonner");

type El = { type?: unknown; props: Record<string, unknown> & { children?: unknown } };
const el = (x: unknown) => x as El;
const classes = (x: unknown) => String(el(x).props.className ?? "").split(/\s+/);

describe("ui/dropdown-menu.tsx (lane 70253 hand mutants)", () => {
  // Both callers (chrome.tsx's account menu, sort-menu.tsx) pass align="end", so the `align`
  // default is unread and not pinned; sort-menu leaves side, alignOffset and sideOffset to these.
  it("the content opens below its trigger, 4 px away, unless the caller says otherwise", () => {
    const portal = el(dd.DropdownMenuContent({}));
    expect(portal.type).toBe(MenuPrimitive.Portal);
    const positioner = el(portal.props.children);
    expect(positioner.type).toBe(MenuPrimitive.Positioner);
    console.log(`70253 menu defaults: side=${positioner.props.side} alignOffset=${positioner.props.alignOffset} sideOffset=${positioner.props.sideOffset}`);
    expect(positioner.props).toMatchObject({ alignOffset: 0, side: "bottom", sideOffset: 4 });
    const custom = el(el(dd.DropdownMenuContent({ align: "end", sideOffset: 8 })).props.children);
    expect(custom.props).toMatchObject({ align: "end", sideOffset: 8 });
  });

  it("the caller's className wins over the popup's own width and padding (mutant: drop className)", () => {
    const popup = el(el(el(dd.DropdownMenuContent({ className: "w-60 rounded-xl p-1.5" })).props.children).props.children);
    expect(popup.type).toBe(MenuPrimitive.Popup);
    const c = classes(popup);
    console.log(`70253 menu popup width/padding: ${c.filter((x) => /^(w-|p-|rounded-)/.test(x)).join(" ")}`);
    expect(c).toContain("w-60");
    expect(c).toContain("p-1.5");
    expect(c).not.toContain("w-(--anchor-width)");
    expect(c).not.toContain("p-1");
  });

  it("the label is a plain div (no Menu.Group needed) that keeps its text (mutant: drop {...props})", () => {
    const label = el(dd.DropdownMenuLabel({ children: "Sort by" }));
    expect(label.type).toBe("div");
    expect(label.props.children).toBe("Sort by");
  });

  it("an item keeps its handler, its text and the caller's className", () => {
    const onClick = () => {};
    const item = el(dd.DropdownMenuItem({ onClick, className: "px-3", children: "Log out" }));
    expect(item.type).toBe(MenuPrimitive.Item);
    expect(item.props.onClick).toBe(onClick);
    expect(item.props.children).toBe("Log out");
    expect(classes(item)).toContain("px-3");
    expect(classes(item)).not.toContain("px-1.5");
  });
});

describe("ui/button.tsx (lane 70253 hand mutants)", () => {
  it("the default button is the white filled pill at the default height (Rem, Dec 24, 2026: no amber buttons) (mutant: another default variant)", () => {
    const b = el(Button({ children: "Connect Spotify" }));
    const c = classes(b);
    console.log(`70253 default button: ${c.filter((x) => /^(bg-|h-|text-primary)/.test(x)).join(" ")}`);
    expect(c).toContain("bg-[#fafafa]");
    expect(c).toContain("text-[#0a0a0c]");
    expect(c).toContain("h-8");
    expect(b.props.children).toBe("Connect Spotify");
  });

  it("the caller's className is merged last (mutant: drop className from buttonVariants)", () => {
    const c = classes(Button({ size: "lg", className: "w-full p-0" }));
    expect(c).toContain("w-full");
    expect(c).toContain("p-0");
    expect(c).not.toContain("px-2.5");
    expect(c).toContain("h-9");
  });

  it("ghost and outline map to their own classes", () => {
    expect(classes(Button({ variant: "ghost" }))).not.toContain("bg-primary");
    expect(classes(Button({ variant: "outline" }))).toContain("border-border");
  });
});

describe("ui/sonner.tsx (lane 70253 hand mutants)", () => {
  it("the layout's position and offset reach sonner (mutant: drop {...props})", () => {
    const offset = { bottom: "max(6rem, calc(env(safe-area-inset-bottom) + 72px))" };
    const t = el(Toaster({ position: "bottom-center", offset }));
    console.log(`70253 toaster: position=${t.props.position} offset=${JSON.stringify(t.props.offset)}`);
    expect(t.props.position).toBe("bottom-center");
    expect(t.props.offset).toEqual(offset);
  });

  it("every toast carries the class globals.css styles, and globals.css still styles it (mutant: rename cn-toast)", () => {
    const t = el(Toaster({}));
    const cls = (t.props.toastOptions as { classNames: { toast: string } }).classNames.toast;
    expect(cls).toBe("cn-toast");
    const css = fs.readFileSync(path.resolve(__dirname, "..", "src/app/globals.css"), "utf8");
    expect(css).toContain(`[data-sonner-toast].${cls} {`);
    expect(css).toContain(`[data-sonner-toast][data-type="error"].${cls} {`);
  });

  it("the toast palette is the inverted foreground/background pair", () => {
    const style = el(Toaster({})).props.style as Record<string, string>;
    expect(style["--normal-bg"]).toBe("var(--foreground)");
    expect(style["--normal-text"]).toBe("var(--background)");
    expect(style["--normal-border"]).toBe("transparent");
    expect(style["--border-radius"]).toBe("var(--radius)");
  });
});
