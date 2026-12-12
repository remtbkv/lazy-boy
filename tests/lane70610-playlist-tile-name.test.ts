// Lane 70610 (finding 70529-10), copied from lane 70529's accessibility review: each Playlists tile is
// one link holding the cover (PlaylistThumb's <img>) and the name again as text, so an alt of the
// playlist's name made the link's accessible name say it twice ("Alpha Alpha 40 songs"); VoiceOver on
// the phone read every tile that way. PlaylistThumb's image is decorative (alt=""), as AlbumThumb's is.
// The grid and the thumb are both real here (lane 70213 stubs the thumb); rendered through
// react-dom/server. Stubbed: SortMenu, SearchIsland, useTabReset. No store, fetch or Spotify.
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { getByRole, parse, roles } from "./lane70610-a11y-query";

vi.mock("@/components/sort-menu", () => ({ SortMenu: () => null }));
vi.mock("@/app/(app)/search-island", () => ({ SearchIsland: () => null }));
vi.mock("@/lib/tab-reset", () => ({ useTabReset: () => {} }));

const { PlaylistsGrid } = await import("@/app/(app)/playlists/playlists-grid");

const pl = (id: string, name: string, trackCount: number, image: string | null) => ({ id, name, ownerId: "me", image, trackCount });

function render() {
  return parse(
    renderToStaticMarkup(
      createElement(PlaylistsGrid, {
        playlists: [pl("a", "Alpha", 40, "https://i.scdn.co/a"), pl("b", "Bravo", 5, null)],
        owned: 2,
        uniqueSongs: 0,
      }),
    ),
  );
}

describe("70529-10: playlists grid tile names", () => {
  it("control: a tile without a cover is named by its text once", () => {
    expect(() => getByRole(render(), "link", { name: "Bravo 5 songs" })).not.toThrow();
  });

  it("a tile with a cover is named once too, not 'Alpha Alpha 40 songs'", () => {
    const names = roles(render(), "link").map((l) => l.name);
    expect(names).toContain("Alpha 40 songs");
  });
});
