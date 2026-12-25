// Lane 72785 (Rem, Dec 24, 2026: the header's logo is the one logo, except where the header is hidden): on a phone
// the focused search pill docks over the header and covers its Spotify logo, so Playlists shows the full logo under
// the header for exactly that long. The real SearchIsland and SpotifyMark, with the phone probe and the pill's focus
// state handed in. The geometry was measured in a browser on the lane's build.
import { readFileSync } from "node:fs";
import path from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ phone: false, focused: false }));
vi.mock("react", async (orig) => {
  const real = await orig<typeof import("react")>();
  let s = 0;
  return {
    ...real,
    // SearchIsland's three, in order: progress, travel, focused.
    useState: (init: unknown) => [s++ % 3 === 2 ? h.focused : init, () => {}],
    useSyncExternalStore: () => h.phone,
  };
});
vi.mock("@/components/now-playing-context", () => ({ useNowPlaying: () => ({ playing: null }) }));
const { SearchIsland } = await import("@/app/(app)/search-island");

function render(phone: boolean, focused: boolean, query = "", props: { headerLogo?: boolean; stayDocked?: boolean } = { headerLogo: true }) {
  Object.assign(h, { phone, focused });
  return renderToStaticMarkup(createElement(SearchIsland, { query, onQuery: () => {}, placeholder: "Search", ...props }));
}
/** The class of the element that holds the logo, or null without one. */
const row = (html: string) => html.match(/<div(?: data-search-logo="")? class="([^"]*)"><a [^>]*data-spotify-mark/)?.[1] ?? null;

describe("72785: Spotify's logo while Playlists' phone search covers the header", () => {
  it("shows the full logo while the pill is docked over the header", () => {
    for (const query of ["", "la"]) {
      const html = render(true, true, query);
      expect(html).toContain("top-2 z-50"); // the pill is over the header
      expect(html).toContain('data-search-logo=""');
      expect(row(html)!.split(" ")).not.toContain("hidden");
      expect(html.match(/<img [^>]*>/g)).toHaveLength(1);
      expect(html).toContain('src="/spotify-logo-white.svg"');
    }
  });
  it("is undisplayed whenever the header is in view: before search, after the keyboard leaves, and on a computer", () => {
    for (const [phone, focused, query] of [[true, false, ""], [true, false, "la"], [false, true, "la"], [false, false, ""]] as const) {
      const html = render(phone, focused, query);
      expect(html).not.toContain("top-2 z-50");
      expect(html).not.toContain("data-search-logo");
      expect(row(html)).toBe("hidden");
    }
  });
  it("Home's pill has none: Home places its own", () => {
    expect(render(true, true, "la", { stayDocked: true })).not.toContain("data-spotify-mark");
  });
  it("Playlists asks for it and makes room for the row", () => {
    const g = readFileSync(path.join(__dirname, "../src/app/(app)/playlists/playlists-grid.tsx"), "utf8");
    expect(g).toMatch(/<SearchIsland [^>]*\bheaderLogo\b/);
    expect(g).toContain("has-[[data-search-logo]]:pt-14");
    expect(render(true, true)).toMatch(/data-search-logo="" class="[^"]* -top-2 flex h-\[calc\(7\.5rem\+1px\)\] [^"]*pt-\[calc\(4rem\+1px\)\]/);
  });
});
