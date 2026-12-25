// Lane 72741 (Rem, Dec 24, 2026: why are some buttons amber?): Button's default variant filled with
// bg-primary, the amber accent, until d340d951. Nothing under src fills with the accent now, and a
// join request's row has one filled button, its first decision.
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { decisionsFor } from "@/lib/admin-requests";
import { copy, ESCAPED, unescape } from "./copy-text";

vi.mock("@/components/user-context", () => ({ useUid: () => "aaaaaaaaaaaa" }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: () => {} }) }));
vi.mock("@/app/(app)/admin/requests/actions", () => ({ decideRequestAction: async () => {}, joinLinkAction: async () => {} }));

const SRC = path.join(__dirname, "../src");

describe("no amber button", () => {
  it("nothing fills with the accent (ui/badge.tsx's default aside, which no Badge uses)", () => {
    const files = (readdirSync(SRC, { recursive: true }) as string[]).filter((f) => f.endsWith(".tsx") && f !== path.join("components", "ui", "badge.tsx"));
    expect(files.length).toBeGreaterThan(50);
    expect(files.filter((f) => /\bbg-primary\b/.test(readFileSync(path.join(SRC, f), "utf8")))).toEqual([]);
    const badges = files.flatMap((f) => readFileSync(path.join(SRC, f), "utf8").match(/<Badge\b[^>]*>/g) ?? []);
    expect(badges.length).toBeGreaterThan(0);
    expect(badges.filter((b) => !/variant="(?!default)\w+"/.test(b))).toEqual([]);
  });

  it.each([
    ["pending", "robot", [copy("AD4")], [copy("AD5"), copy("AD6")]],
    ["pending", "manual", [copy("AD5")], [copy("AD6")]],
    ["rem_ok", "robot", [copy("AD5")], [copy("AD6")]],
  ] as const)("a %s request under %s fills one button", async (state, mode, filled, rest) => {
    const { RequestRow } = await import("@/app/(app)/admin/requests/request-row");
    const html = renderToStaticMarkup(createElement(RequestRow, { id: "r", name: "N", email: "n@example.invalid", decisions: decisionsFor(state, mode) }));
    expect(html).not.toContain("<p"); // no state line, and no error or note before a press (Rem, Dec 24)
    const buttons = [...html.matchAll(/<button[^>]*class="([^"]*)"[^>]*>([^<]*)</g)].map((m) => ({ white: m[1].split(/\s+/).includes("bg-[#fafafa]"), text: m[2].replace(ESCAPED, unescape) }));
    expect(buttons.filter((b) => b.white).map((b) => b.text)).toEqual(filled);
    expect(buttons.filter((b) => !b.white && !b.text.startsWith("Copy")).map((b) => b.text)).toEqual(rest);
  });
});
