// Lane 70462 (hand mutants over ui/badge.tsx and ui/skeleton.tsx; ui/card.tsx and ui/input.tsx
// have no importer in src at e8c51d7, so no user renders them). The only test that reaches the
// badge (remove-duplicate-copy) counts `>duplicate</span>`, and no test renders a skeleton: a
// duplicate badge drawn in the primary color, at text-xs instead of the caller's 10 px, or without
// the caller's shrink-0, and loading skeletons that stopped pulsing, lost their fill, lost the
// caller's size or rounded at rounded-md over the caller's own radius, all passed the full npm test.
// Each case names the mutants it fails on.
//
// Rendered with react-dom/server (no DOM in this repo), as lane70253-ui-primitives.test.ts does.
// Real: badge.tsx, skeleton.tsx, playlists/loading.tsx, lib/utils.ts (cn), Base UI's useRender.
// No store, fetch or Spotify.
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { Badge } from "@/components/ui/badge";
import { Skeleton } from "@/components/ui/skeleton";
import PlaylistsLoading from "@/app/(app)/playlists/loading";

const classOf = (html: string) => (html.match(/class="([^"]*)"/)?.[1] ?? "").split(/\s+/);

describe("ui/badge.tsx: the playlist page's duplicate badge (track-list.tsx:241)", () => {
  // The exact props track-list.tsx passes.
  const html = renderToStaticMarkup(
    createElement(Badge, { variant: "secondary", className: "shrink-0 text-[10px]" }, "duplicate"),
  );
  const c = classOf(html);

  it("draws in the secondary colors, not the amber primary (mutant B1)", () => {
    console.log(`70462 badge: ${html}`);
    expect(c).toContain("bg-secondary");
    expect(c).toContain("text-secondary-foreground");
    expect(c).not.toContain("bg-primary");
  });

  it("the caller's 10 px text and shrink-0 win over the base text-xs (mutants B2, B3)", () => {
    expect(c).toContain("text-[10px]");
    expect(c).toContain("shrink-0");
    expect(c).not.toContain("text-xs");
  });

  it("stays on one line next to a long title (mutant B6)", () => {
    expect(c).toContain("whitespace-nowrap");
  });
});

describe("ui/skeleton.tsx: the loading placeholders", () => {
  it("a skeleton pulses, is filled, and the caller's radius and size win over rounded-md (mutants S1-S4)", () => {
    const html = renderToStaticMarkup(createElement(Skeleton, { className: "h-10 w-28 rounded-full" }));
    const c = classOf(html);
    console.log(`70462 skeleton: ${html}`);
    expect(c).toEqual(expect.arrayContaining(["animate-pulse", "bg-muted", "h-10", "w-28", "rounded-full"]));
    expect(c).not.toContain("rounded-md");
  });

  it("every placeholder on /playlists' loading page pulses with the caller's shape", () => {
    const html = renderToStaticMarkup(createElement(PlaylistsLoading));
    const divs = [...html.matchAll(/<div data-slot="skeleton" class="([^"]*)"/g)].map((m) => m[1].split(/\s+/));
    console.log(`70462 /playlists loading: ${divs.length} skeletons, first ${divs[0]?.join(" ")}`);
    // 24 for the grid's 8 tiles, the sort, and the stats: one line on desktop, three on a phone (lane 72746).
    expect(divs.length).toBe(28);
    for (const c of divs) {
      expect(c).toContain("animate-pulse");
      expect(c).toContain("bg-muted");
      expect(c.some((x) => x === "rounded" || x === "rounded-xl")).toBe(true);
      expect(c).not.toContain("rounded-md");
    }
  });
});
