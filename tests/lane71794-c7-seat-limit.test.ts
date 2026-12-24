// Lane 71794, Spotify-terms change 71779 C7: Spotify's limit is the app owner plus five others
// (User Management, Dec 2026: "The app owner is always allowed. You don't need to add yourself, and
// you don't count toward the limit." and "Up to 5 other users can be added"). Known answers: the app
// holds six places (app-db.ts SEATS and invite.mjs's own copy), and every page that states the limit
// says "six people, Rem included" (or "up to five friends"), Rem's wording (Dec 19, 4:55 AM, row 9;
// land 71758), never "five people" or "four friends".
import { readFileSync } from "node:fs";
import path from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("@/app/(app)/actions", () => ({ login: async () => {} }));

const text = (html: string) => html.replace(/<[^>]+>/g, "").replace(/&#x27;|&apos;/g, "'").replace(/\s+/g, " ");
const OLD = [/five people/i, /four friends/i];

describe("71779 C7: the limit as Spotify states it", () => {
  it("six places: Rem and five friends, in the app and in invite.mjs", async () => {
    const { SEATS } = await import("@/lib/app-db");
    expect(SEATS).toBe(6);
    const invite = readFileSync(path.resolve(__dirname, "../scripts/invite.mjs"), "utf8");
    expect(invite).toMatch(/^const SEATS = 6;/m);
  });

  // Lane 72094: /join's form, with its counter and "Six people in all" line, gave way to "/"'s
  // two-field form (Rem, Dec 21, 12:42 AM); its full notice is the one place left that states the limit.
  it("/'s request form's full notice says five new members (Rem's words, Dec 23)", async () => {
    const { SignupScreen } = await import("@/app/signup-screens");
    const open = text(renderToStaticMarkup(createElement(SignupScreen, { screen: { kind: "form", error: null } })));
    const full = text(renderToStaticMarkup(createElement(SignupScreen, { screen: { kind: "form", error: "full" } })));
    expect(full).toContain("Lazy Boy is full: Spotify lets it have up to five new members.");
    for (const t of [open, full]) for (const re of OLD) expect(t).not.toMatch(re);
  });

  it("/terms and /privacy say the same", async () => {
    const { default: Terms } = await import("@/app/(legal)/terms/page");
    const { default: Privacy } = await import("@/app/(legal)/privacy/page");
    const terms = text(renderToStaticMarkup(createElement(Terms)));
    const privacy = text(renderToStaticMarkup(createElement(Privacy)));
    expect(terms).toContain("Lazy Boy has room for six people, Rem included, and Rem decides who joins.");
    expect(privacy).toContain("runs for himself and up to five friends.");
    for (const t of [terms, privacy]) for (const re of OLD) expect(t).not.toMatch(re);
  });
});
