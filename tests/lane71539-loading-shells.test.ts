// Lane 70253 (hand mutants over the route loading shells). No test imported any of the four
// loading.tsx files, so a shell that lost a whole band (Home's action pills, the Playlists grid,
// Friends' rows), laid the grid out as a list, or pointed the playlist page's back link the wrong
// way passed the full npm test. Each shell's own comment says what it mirrors: Home's body
// (greeting, action pills, the day strip, song rows), the Playlists grid (stats line + sort, then a
// card grid), a playlist's page (the "All playlists" back link, cover + title, track rows) and
// Friends (heading, lead line, ruled rows), each inside the page's own <main>, none with a header
// skeleton (the layout renders the real header). The comments call each shell "an estimate of the
// layout, not a replica", so these cases pin which bands each shell has, never how many blocks.
//
// The repo has no DOM test environment, so each shell is rendered with react-dom/server (lane 8570's
// style) and the markup is read. Real: the four loading.tsx files, ui/skeleton.tsx, lucide-react.
// No store, fetch or Spotify.
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { copy, html as escaped } from "./copy-text";

async function html(mod: Promise<{ default: () => unknown }>): Promise<string> {
  const { default: Shell } = await mod;
  return renderToStaticMarkup(createElement(Shell as () => React.ReactElement));
}
const count = (s: string, re: RegExp) => (s.match(re) ?? []).length;

describe("route loading shells (lane 70253 hand mutants)", () => {
  it("Home: greeting, a row of action pills, the day strip and song rows, inside <main>, no header", async () => {
    const h = await html(import("@/app/(app)/home/loading"));
    console.log(
      `70253 home shell: pills=${count(h, /rounded-full/g)} day blocks=${count(h, /flex-1 rounded-xl/g)} rows=${count(h, /size-10 shrink-0/g)}`,
    );
    expect(h.startsWith("<main")).toBe(true);
    expect(count(h, /<header/g)).toBe(0);
    expect(count(h, /rounded-full/g)).toBeGreaterThan(0);
    expect(count(h, /flex-1 rounded-xl/g)).toBeGreaterThan(0);
    expect(count(h, /size-10 shrink-0/g)).toBeGreaterThan(0);
  });

  it("Playlists: the stats line and sort, then a card grid, inside <main>, not Home's shape", async () => {
    const h = await html(import("@/app/(app)/playlists/loading"));
    console.log(`70253 playlists shell: grid=${count(h, /<ul class="grid/g)} cards=${count(h, /aspect-square/g)}`);
    expect(h.startsWith("<main")).toBe(true);
    expect(count(h, /<header/g)).toBe(0);
    expect(count(h, /<ul class="grid/g)).toBe(1);
    expect(count(h, /aspect-square/g)).toBeGreaterThan(0);
    expect(count(h, /rounded-full/g)).toBe(0);
  });

  it("a playlist: the All playlists back link with a LEFT arrow, cover + title, track rows", async () => {
    const h = await html(import("@/app/(app)/playlists/[id]/loading"));
    console.log(`70253 playlist shell: left=${h.includes("lucide-arrow-left")} right=${h.includes("lucide-arrow-right")}`);
    expect(h.startsWith("<main")).toBe(true);
    expect(count(h, /<header/g)).toBe(0);
    expect(h).toContain(escaped(copy("PD1")));
    expect(h).toContain("lucide-arrow-left");
    expect(h).not.toContain("lucide-arrow-right");
    expect(count(h, /size-40 shrink-0/g)).toBe(1);
    expect(count(h, /size-10 rounded/g)).toBeGreaterThan(0);
  });

  it("Friends: heading, lead line, ruled rows, inside <main>, not Home's shape", async () => {
    const h = await html(import("@/app/(app)/friends/loading"));
    console.log(`70253 friends shell: rows=${count(h, /<li class="border-b/g)}`);
    expect(h.startsWith("<main")).toBe(true);
    expect(count(h, /<header/g)).toBe(0);
    expect(count(h, /<li class="border-b/g)).toBeGreaterThan(0);
    expect(count(h, /rounded-full/g)).toBe(0);
  });

  it("the four shells are four different shapes", async () => {
    const all = await Promise.all([
      html(import("@/app/(app)/home/loading")),
      html(import("@/app/(app)/playlists/loading")),
      html(import("@/app/(app)/playlists/[id]/loading")),
      html(import("@/app/(app)/friends/loading")),
    ]);
    expect(new Set(all).size).toBe(4);
  });
});
