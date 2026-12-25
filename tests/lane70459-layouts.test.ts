// Lane 70459 (hand mutants over src/app/layout.tsx and src/app/(legal)/layout.tsx). The root layout was only invoked by the authz cells (no store
// write, no Spotify call), so dropping `dark`, the page itself, the title, the icon or the
// localhost canonicalizer passed, and the legal layout's nav links were never read.
// Each case names the mutants it fails on (REPORT.md in the lane's scratch folder).
//
// No DOM: the root layout is called as a function and its element tree is read (lane 70253's
// style); the canonicalizer's script runs against a stub `location`. No store, fetch or Spotify.
import { existsSync } from "node:fs";
import path from "node:path";
import { createElement, isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { copy, html as escaped } from "./copy-text";

vi.mock("next/font/google", () => ({
  Figtree: () => ({ variable: "font-figtree-var" }),
  Geist_Mono: () => ({ variable: "font-mono-var" }),
}));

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

describe("70459 the root layout", async () => {
  const mod = await import("@/app/layout");
  const { Toaster } = await import("@/components/ui/sonner");
  const tree = walk(mod.default({ children: createElement("p", { id: "page-70459" }) }));
  const of = (type: unknown) => tree.find((e) => e.type === type);

  it("names the app Lazy Boy with an icon that exists (mutants L2, L3)", () => {
    expect(mod.metadata.title).toBe(copy("SH1")); // docs/design/directions/COMMON.md: "Lazy Boy" only
    const icon = (mod.metadata.icons as { icon: string }).icon;
    expect(existsSync(path.join(ROOT, "public", icon))).toBe(true);
  });

  it("puts the dark class and both font variables on <html>, select-none on <body> (mutants L1, L7)", () => {
    // globals.css: `@custom-variant dark (&:is(.dark *))`, so the ui/ primitives' dark: utilities
    // apply only under .dark; content opts back in with select-text.
    const cls = String(of("html")?.props.className).split(/\s+/);
    expect(cls).toEqual(expect.arrayContaining(["dark", "font-figtree-var", "font-mono-var"]));
    expect(String(of("body")?.props.className).split(/\s+/)).toContain("select-none");
  });

  it("renders the page it is given (mutant L8)", () => {
    expect(tree.some((e) => e.props.id === "page-70459")).toBe(true);
  });

  it("keeps the toasts low and centered above the search pill (mutant L6)", () => {
    expect(of(Toaster)?.props).toMatchObject({
      position: "bottom-center",
      offset: { bottom: "max(6rem, calc(env(safe-area-inset-bottom) + 72px))" },
    });
  });

  describe("the host canonicalizer", () => {
    const script = String((of("script")?.props.dangerouslySetInnerHTML as { __html: string }).__html);
    const run = (href: string) => {
      const u = new URL(href);
      const replace = vi.fn();
      const location = { hostname: u.hostname, port: u.port, pathname: u.pathname, search: u.search, hash: u.hash, replace };
      new Function("location", script)(location);
      return replace.mock.calls.map((c) => c[0]);
    };

    it("moves localhost to 127.0.0.1 with the port, path, query and hash (mutants L4, L5)", () => {
      expect(run("http://localhost:3000/login?callbackUrl=%2Fhome#x")).toEqual([
        "http://127.0.0.1:3000/login?callbackUrl=%2Fhome#x",
      ]);
      expect(run("http://localhost/privacy")).toEqual(["http://127.0.0.1/privacy"]);
    });

    it("does nothing on 127.0.0.1 or a deployed host (mutant L4)", () => {
      expect(run("http://127.0.0.1:3000/home")).toEqual([]);
      expect(run("https://lazyboy.example.app/home")).toEqual([]);
    });
  });
});

describe("70459 the legal layout", async () => {
  const { default: Legal } = await import("@/app/(legal)/layout");
  const html = renderToStaticMarkup(createElement(Legal, null, createElement("p", null, "body-70459")));

  it("links Sign in, Privacy Policy and Terms of Use to pages that exist (mutants G1, G2)", () => {
    const links = [...html.matchAll(/<a href="([^"]*)">([^<]*)<\/a>/g)].map((m) => [m[2], m[1]]);
    expect(links).toEqual([[escaped(copy("LG57")), "/login"], [escaped(copy("LG2")), "/privacy"], [escaped(copy("LG1")), "/terms"]]);
    expect(existsSync(path.join(ROOT, "src/app/(auth)/login/page.tsx"))).toBe(true);
  });

  it("lets the policy text be selected under the root's select-none, and renders it (mutants G3, G4)", () => {
    expect(html).toMatch(/<main class="[^"]*\bselect-text\b/);
    expect(html).toContain("body-70459");
  });
});
