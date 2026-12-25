// Lane 70213 (hand mutants over the client shell). src/app/(app)/playlists/playlists-grid.tsx, the
// Playlists page's grid, is imported by no test that renders it (the authz suites call the page,
// which returns the grid unrendered). The real PlaylistsGrid rendered with react-dom/server, with
// its three pieces of state (query, sort, direction) handed in per case through a stand-in
// useState that records each setter call; the SortMenu stub records the props it is given, so its
// two handlers can be called as a click would. Real: the grid, fuzzyFilter, next/link. Stubbed:
// SortMenu, PlaylistThumb, SearchIsland (a marker), useTabReset. No store, fetch or Spotify.
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { StoredPlaylist } from "@/lib/db";
import { copy, html, html as escaped } from "./copy-text";

const h = vi.hoisted(() => ({
  states: [] as unknown[], // query, sort, dir
  setters: [] as [number, unknown][],
  sortMenu: null as null | { onSelect: (k: string) => void; onToggleDirection: () => void },
}));

vi.mock("react", async (orig) => {
  const real = await orig<typeof import("react")>();
  let s = 0;
  return {
    ...real,
    useState: (init: unknown) => {
      const i = s++ % 3;
      return [h.states[i] ?? init, (v: unknown) => void h.setters.push([i, v])];
    },
  };
});
vi.mock("@/components/sort-menu", () => ({
  SortMenu: (p: NonNullable<typeof h.sortMenu>) => {
    h.sortMenu = p;
    return null;
  },
}));
vi.mock("@/components/playlist-thumb", () => ({ PlaylistThumb: () => null }));
vi.mock("@/app/(app)/search-island", () => ({
  SearchIsland: () => createElement("i", { "data-island": "1" }),
}));
vi.mock("@/lib/tab-reset", () => ({ useTabReset: () => {} }));

const { PlaylistsGrid } = await import("@/app/(app)/playlists/playlists-grid");

const pl = (id: string, name: string, trackCount: number): StoredPlaylist => ({
  id,
  name,
  ownerId: "me",
  image: null,
  trackCount,
});
// Native library order: b, a, c.
const LIB = [pl("b", "Bravo", 5), pl("a", "Alpha", 40), pl("c", "Charlie", 12)];

function render(
  playlists: StoredPlaylist[],
  state: [query?: string, sort?: string, dir?: string] = [],
  uniqueSongs = 0,
): string {
  h.states = state;
  return renderToStaticMarkup(createElement(PlaylistsGrid, { playlists, owned: playlists.length, uniqueSongs }));
}
const order = (html: string) => [...html.matchAll(/href="\/playlists\/([^"]+)"/g)].map((m) => m[1]);
const setterCalls = (i: number) => h.setters.filter(([j]) => j === i).map(([, v]) => v);

beforeEach(() => {
  h.setters = [];
  h.sortMenu = null;
});

describe("70213: playlists grid order", () => {
  it("Recents ascending is the library's own order, descending reverses it", () => {
    expect(order(render(LIB, ["", "recents", "asc"]))).toEqual(["b", "a", "c"]);
    expect(order(render(LIB, ["", "recents", "desc"]))).toEqual(["c", "a", "b"]);
  });

  it("Songs descending puts the most songs first, ascending the fewest", () => {
    expect(order(render(LIB, ["", "songs", "desc"]))).toEqual(["a", "c", "b"]);
    expect(order(render(LIB, ["", "songs", "asc"]))).toEqual(["b", "c", "a"]);
  });

  it("Name ascending is A to Z", () => {
    expect(order(render(LIB, ["", "name", "asc"]))).toEqual(["a", "b", "c"]);
  });

  // 70374-1 (lane 70393): Name must honor the direction too; red when the sort drops `f *`.
  it("Name descending is Z to A", () => {
    expect(order(render(LIB, ["", "name", "desc"]))).toEqual(["c", "b", "a"]);
  });

  // 70400-1 (lane 70416): LIB's ids follow its names, so a sort by id passed both Name cases.
  // Here the ids run against the names: by id is a, b, c; by name is b, c, a.
  it("Name sorts by the name when the ids run the other way", () => {
    const L = [pl("a", "Charlie", 1), pl("b", "Alpha", 2), pl("c", "Bravo", 3)];
    expect(order(render(L, ["", "name", "asc"]))).toEqual(["b", "c", "a"]);
    expect(order(render(L, ["", "name", "desc"]))).toEqual(["a", "c", "b"]);
  });

  // 70420-1 (lane 70439): every Name case above capitalizes its names, so a code-point compare
  // passed them all. localeCompare puts "alpha" before "Bravo"; code points put capitals first.
  it("Name sorts a lowercase name by its letter, not after the capitals", () => {
    const L = [pl("z", "Bravo", 1), pl("y", "alpha", 2), pl("x", "Charlie", 3)];
    expect(order(render(L, ["", "name", "asc"]))).toEqual(["y", "z", "x"]);
  });
});

describe("70213: playlists grid sort control", () => {
  it("picking Songs opens it most-songs-first, picking Name opens it A to Z", () => {
    render(LIB, ["", "recents", "asc"]);
    h.sortMenu!.onSelect("songs");
    h.sortMenu!.onSelect("name");
    expect(setterCalls(1)).toEqual(["songs", "name"]);
    expect(setterCalls(2)).toEqual(["desc", "asc"]);
  });

  it("picking the key already active leaves the direction the user set", () => {
    render(LIB, ["", "songs", "asc"]);
    h.sortMenu!.onSelect("songs");
    expect(h.setters).toEqual([]);
  });

  it("the direction control flips each way", () => {
    render(LIB, ["", "recents", "asc"]);
    h.sortMenu!.onToggleDirection();
    const flip = setterCalls(2)[0] as (d: string) => string;
    expect([flip("asc"), flip("desc")]).toEqual(["desc", "asc"]);
  });
});

describe("70213: playlists grid header and empty states", () => {
  it("the songs number is the unique count once computed, the raw sum before", () => {
    expect(render(LIB, [], 50)).toContain(`>50</span> ${html(copy("PL6"))}`);
    expect(render(LIB, [], 0)).toContain(`>57</span> ${html(copy("PL6"))}`);
  });

  it("a search with no match says so; an empty library says it has none", () => {
    expect(render(LIB, ["zzz"])).toContain(escaped(copy("PL8", { query: "zzz" })));
    expect(render([], [""])).toContain(escaped(copy("PL7")));
  });

  it("the search island appears from 20 playlists", () => {
    const many = (n: number) => Array.from({ length: n }, (_, i) => pl(`p${i}`, `P${i}`, i));
    expect(render(many(20))).toContain("data-island");
    expect(render(many(19))).not.toContain("data-island");
  });
});
