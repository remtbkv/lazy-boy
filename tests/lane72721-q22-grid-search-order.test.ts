// Rem's call 22 A (Dec 23, 2026; 70807-2): under a search the Playlists grid lists the best match
// first whatever the sort. Before, Recents descending reversed the match rank, so the exact name came
// last ("old chinese" listed "Chinese Old Songs" first), and Name and Songs dropped the rank.
// Harness: tests/lane70213-playlists-grid.test.ts's (useState stand-in, static render).
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { StoredPlaylist } from "@/lib/db";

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

const SEARCH = [pl("x1", "Chinese Old Songs", 30), pl("x2", "older chinese parse", 3), pl("x3", "old chinese", 9)];

describe("70807-2: a search lists the best match first", () => {
  it.each([
    ["recents", "asc"],
    ["recents", "desc"],
    ["name", "asc"],
    ["name", "desc"],
    ["songs", "asc"],
    ["songs", "desc"],
  ])("under %s %s the exact name leads", (sort, dir) => {
    expect(order(render(SEARCH, ["old chinese", sort, dir]))[0]).toBe("x3");
  });

  it("(control) with no query the sort still orders the grid", () => {
    expect(order(render(SEARCH, ["", "recents", "desc"]))).toEqual(["x3", "x2", "x1"]);
    expect(order(render(SEARCH, ["", "songs", "desc"]))).toEqual(["x1", "x3", "x2"]);
  });
});
