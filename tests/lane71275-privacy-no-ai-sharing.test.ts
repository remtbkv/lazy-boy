// Lane 71275 kill test for mutants P1 and P2 of src/app/(legal)/privacy/page.tsx.
// c96dbfa2 (Rem, Dec 13: "Lazy Boy has no AI features", CLAUDE.md:14) removed Describe a playlist
// and with it the policy's one sharing exception (typed words sent to Anthropic) and "build a
// playlist you describe" from "Why". The page's own rule (privacy/page.tsx:6-7): "Every statement
// here must be true of the code as it runs today". No test pins either removal: lane70321's
// privacy test went with c96dbfa2 and tests/legal-pages.test.ts names no sharing sentence.
//
// Rendered with react-dom/server as tests/legal-pages.test.ts does.
// Landed by lane 71322 for finding 71275-1.
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { copy, ESCAPED, unescape } from "./copy-text";

const text = async () => {
  const { default: Privacy } = await import("@/app/(legal)/privacy/page");
  return renderToStaticMarkup(createElement(Privacy))
    .replace(/<[^>]+>/g, " ")
    .replace(ESCAPED, unescape)
    .replace(/\s+/g, " ");
};

describe("71275: /privacy promises no AI feature the app no longer has", () => {
  // feat/friends (docs/FRIENDS.md §9): the one exception is a friend the person linked with, which
  // the page spells out; no AI feature or other recipient is.
  it("shares with no one but a linked friend, and no AI feature (mutant P1)", async () => {
    const t = await text();
    expect(t).toContain(`${copy("LG31")} ${copy("LG32")}`);
    expect(t).toContain(copy("LG34"));
    expect(t).not.toMatch(/except the one case/i);
    expect(t).not.toMatch(/Describe a playlist/i);
  });

  it("names Anthropic only as the maintainer's assistant, never as a recipient (mutants P1, P2)", async () => {
    const t = await text();
    expect(t).toContain(copy("LG30"));
    expect(t.replace(copy("LG30"), "")).not.toContain("Anthropic");
  });

  it("lists no AI use among the reasons (mutant P2)", async () => {
    const t = await text();
    expect(t).toContain(copy("LG20"));
    expect(t).not.toMatch(/playlist you describe/i);
  });
});
