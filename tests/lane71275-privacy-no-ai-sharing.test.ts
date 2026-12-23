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

const text = async () => {
  const { default: Privacy } = await import("@/app/(legal)/privacy/page");
  return renderToStaticMarkup(createElement(Privacy))
    .replace(/<[^>]+>/g, " ")
    .replace(/&#x27;|&apos;/g, "'")
    .replace(/\s+/g, " ");
};

describe("71275: /privacy promises no AI feature the app no longer has", () => {
  // feat/friends (docs/FRIENDS.md §9): the one exception is a friend the person linked with, which
  // the page spells out; no AI feature or other recipient is.
  it("shares with no one but a linked friend, and no AI feature (mutant P1)", async () => {
    const t = await text();
    expect(t).toContain("Who it is shared with No one, unless you link with a friend on the Friends page.");
    expect(t).toContain("Lazy Boy shows no ads");
    expect(t).not.toMatch(/except the one case/i);
    expect(t).not.toMatch(/Describe a playlist/i);
  });

  it("names Anthropic only as the maintainer's assistant, never as a recipient (mutants P1, P2)", async () => {
    const t = await text();
    expect(t.match(/Anthropic/g)).toHaveLength(1);
    expect(t).toContain("Rem uses an AI assistant (Anthropic's Claude) to maintain the app. It works only with Rem's own data and never reads yours.");
  });

  it("lists no AI use among the reasons (mutant P2)", async () => {
    const t = await text();
    expect(t).toContain("merge, clean or compare playlists, queue or play songs).");
    expect(t).not.toMatch(/playlist you describe/i);
  });
});
