// Lane 71794, Spotify-terms change 71779 C2. Developer Policy II.4: "Metadata, cover art and Audio
// Preview Clips must be accompanied by a link back to the applicable album, content or playlist on
// the Spotify Service." Design guidelines: link words "OPEN SPOTIFY, PLAY ON SPOTIFY or LISTEN ON
// SPOTIFY"; artwork "corners rounded ... 4px", "Don't crop the artwork in any way"; a like says
// "Added to Liked Songs". Known answers, from the real components rendered with react-dom/server:
// - every song menu (a playlist row's, a plain one, Home's play-only one) ends with one Listen on
//   Spotify link to open.spotify.com/track/<id> in a new tab (lane 71028's 70992-1 cases, as on main);
// - each grid tile links to open.spotify.com/playlist/<id> (the playlist page's own button was removed
//   on Rem's word, Dec 22), from
//   outside the tile's own link (a link cannot hold one);
// - the now-playing chip, on a pointer device, links to its song;
// - every cover is 4px-cornered and object-contain, and no source file still crops with object-cover;
// - the like toast says "Added to Liked Songs".
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { shell } from "@/lib/copy/shell";
import { describe, expect, it, vi } from "vitest";
import { copy, ESCAPED, unescape } from "./copy-text";

vi.mock("next/headers", () => ({ headers: async () => new Headers() }));
vi.mock("@/components/user-context", () => ({ useUid: () => "aaaaaaaaaaaa" }));
vi.mock("@/lib/auth", () => ({}));
vi.mock("@/app/(app)/actions", () => ({
  addToQueueAction: async () => ({ ok: true }),
  playFromPlaylistAction: async () => ({ ok: true }),
  playTrackAction: async () => ({ ok: true }),
  removeFromPlaylistAction: async () => ({ ok: true }),
  saveToLikedAction: async () => ({ ok: true }),
}));
vi.mock("next/navigation", () => ({
  notFound: () => {
    throw new Error("notFound");
  },
  usePathname: () => "/playlists",
  useRouter: () => ({ prefetch: () => {}, push: () => {} }),
}));
vi.mock("@/components/now-playing-context", () => ({
  useNowPlaying: () => ({
    playing: { track: { id: TRACK_ID, title: "Song 71794", artist: "Artist 71794", albumImage: null, album: null }, isPlaying: true, progressMs: 0, durationMs: 1000 },
    toggle: async () => ({ ok: true }),
    playOptimistic: () => {},
    refresh: () => {},
  }),
}));
vi.mock("@/lib/require-user", () => ({ requirePageUser: async () => ({ uid: "ownerownerow" }) }));
vi.mock("@/lib/session", () => ({
  getSpotify: async () => {
    throw new Error("the cached playlist page called Spotify");
  },
}));
vi.mock("@/lib/db", () => ({
  forUser: (uid: string) => ({
    uid,
    getMeId: async () => "me71794",
    getPlaylistTracks: async () => [{ id: TRACK_ID, uri: `spotify:track:${TRACK_ID}`, title: "Song 71794", artist: "A", album: "B", albumImage: null, durationMs: 1000 }],
    getPlaylistSnapshot: async () => "snap",
    getStoredPlaylist: async (id: string) => ({ id, name: "Mix 71794", ownerId: "me71794", image: null, trackCount: 1 }),
  }),
}));
vi.mock("@/components/track-list", () => ({ TrackList: () => null }));
vi.mock("@/components/playlist-tracks-sync", () => ({ PlaylistTracksSync: () => null }));
vi.mock("@/components/sort-menu", () => ({ SortMenu: () => null }));
vi.mock("@/app/(app)/search-island", () => ({ SearchIsland: () => null }));
vi.mock("@/lib/tab-reset", () => ({ useTabReset: () => {} }));

const TRACK_ID = "4uLU6hMCjMI75M1A2tKUQC";
const PLAYLIST_ID = "37i9dQZF1DXcBWIGoYBM5M";
const track = { id: TRACK_ID, title: "Song 71794", artist: "Artist 71794", uri: `spotify:track:${TRACK_ID}` };

/** Every <a> element: its attributes and inner HTML. */
function anchors(html: string): { attrs: Record<string, string>; inner: string; at: number }[] {
  return [...html.matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a>/g)].map((m) => {
    const attrs: Record<string, string> = {};
    for (const a of m[1].matchAll(/([\w-]+)="([^"]*)"/g)) attrs[a[1]] = a[2].replace(ESCAPED, unescape);
    return { attrs, inner: m[2].replace(ESCAPED, unescape), at: m.index ?? 0 };
  });
}

function expectNewTab(a: Record<string, string>) {
  expect(a.target).toBe("_blank");
  expect(a.rel?.split(" ").sort()).toEqual(["noopener", "noreferrer"]);
}

describe("71779 C2: every song menu links the song on Spotify", () => {
  const menu = async (props: Record<string, unknown>) => {
    const { TrackContextMenu } = await import("@/components/track-context-menu");
    const links = anchors(renderToStaticMarkup(createElement(TrackContextMenu, { track, x: 10, y: 10, onClose: () => {}, ...props }))).filter((a) =>
      a.inner.includes(copy("SH20")),
    );
    expect(links).toHaveLength(1);
    expect(links[0].attrs.href).toBe(`https://open.spotify.com/track/${TRACK_ID}`);
    expectNewTab(links[0].attrs);
  };
  it("a playlist row's menu", () => menu({ removeFrom: { playlistId: "p71794", position: 0 } }));
  it("a plain menu", () => menu({}));
  it("Home's play-only menu (day and search rows)", () => menu({ withPlay: true, playOnly: true, playFrom: [{ id: "p1", name: "Mix" }] }));
  it("a like says Added to Liked Songs, Spotify's words", () => {
    const src = readFileSync(path.resolve(__dirname, "../src/components/track-context-menu.tsx"), "utf8");
    expect(src).toContain('saveToLikedAction(uid, track.id), shell("SH34")');
    expect(shell.entries.SH34).toBe(copy("SH34"));
    expect(src + JSON.stringify(shell.entries)).not.toContain("Saved to Liked Songs");
  });
});

describe("71779 C2: playlists link back to Spotify", () => {
  // Rem had the playlist page's Listen on Spotify button removed (Dec 22, 2026); the cover now
  // carries the link back, with no visible button text.
  it("the playlist page's cover links the playlist on Spotify, with no button (Rem, Dec 22)", async () => {
    const { default: Page } = await import("@/app/(app)/playlists/[id]/page");
    const html = renderToStaticMarkup(await Page({ params: Promise.resolve({ id: PLAYLIST_ID }) }));
    const links = anchors(html).filter((a) => a.attrs.href?.startsWith("https://open.spotify.com"));
    expect(links).toHaveLength(1);
    expect(links[0].attrs.href).toBe(`https://open.spotify.com/playlist/${PLAYLIST_ID}`);
    expect(links[0].attrs["aria-label"]).toBe(copy("SH20"));
    expect(links[0].inner).not.toContain(copy("SH20"));
    expectNewTab(links[0].attrs);
  });

  it("each grid tile links its playlist on Spotify, beside the tile's own link, not inside it", async () => {
    const { PlaylistsGrid } = await import("@/app/(app)/playlists/playlists-grid");
    const playlists = ["pA71794", "pB71794"].map((id, i) => ({ id, name: `List ${i}`, image: null, trackCount: 3, ownerId: "me71794" }));
    const html = renderToStaticMarkup(createElement(PlaylistsGrid, { playlists: playlists as never, owned: 2, uniqueSongs: 6 }));
    const tiles = [...html.matchAll(/<li\b[^>]*>([\s\S]*?)<\/li>/g)].map((m) => m[1]);
    expect(tiles).toHaveLength(2);
    tiles.forEach((tile, i) => {
      const as = anchors(tile);
      // The tile's own link first, closed before the Spotify link opens.
      expect(as.map((a) => a.attrs.href)).toEqual([`/playlists/${playlists[i].id}`, `https://open.spotify.com/playlist/${playlists[i].id}`]);
      expect(as[0].inner).not.toContain("<a");
      expect(as[1].attrs["aria-label"]).toBe(copy("SH20"));
      expectNewTab(as[1].attrs);
    });
  });
});

describe("71779 C2: the now-playing chip links its song", () => {
  it("on a pointer device the chip is a link to the song on Spotify", async () => {
    const { NowPlaying } = await import("@/components/now-playing");
    const html = renderToStaticMarkup(createElement(NowPlaying));
    const links = anchors(html);
    expect(links).toHaveLength(1);
    expect(links[0].attrs.href).toBe(`https://open.spotify.com/track/${TRACK_ID}`);
    expect(links[0].attrs["aria-label"]).toBe(copy("SH7", { title: track.title, artist: track.artist }));
    expectNewTab(links[0].attrs);
    expect(html).not.toContain("<button");
  });

  it("den.css pins the chip's text box inside the link as it did inside the button", () => {
    const css = readFileSync(path.resolve(__dirname, "../src/app/(app)/den.css"), "utf8");
    expect(css).toMatch(/\.den-np a > span:last-child/);
    expect(css).toMatch(/\.den-np button > span:last-child/);
  });
});

describe("71779 C2: artwork kept whole with 4px corners", () => {
  const imgClass = (html: string) => html.match(/<img\b[^>]*class="([^"]*)"/)?.[1] ?? "";

  it("AlbumThumb and PlaylistThumb", async () => {
    const { AlbumThumb } = await import("@/components/album-thumb");
    const { PlaylistThumb } = await import("@/components/playlist-thumb");
    const album = renderToStaticMarkup(createElement(AlbumThumb, { src: "https://i.scdn.co/image/a" }));
    expect(imgClass(album)).toMatch(/(^| )rounded-\[4px\]( |$)/);
    expect(imgClass(album)).toMatch(/(^| )object-contain( |$)/);
    const pl = renderToStaticMarkup(createElement(PlaylistThumb, { src: "https://i.scdn.co/image/p", name: "P" }));
    expect(pl).toMatch(/^<div class="[^"]*rounded-\[4px\]/);
    expect(imgClass(pl)).toMatch(/(^| )object-contain( |$)/);
  });

  // The account avatar (ui/avatar.tsx, chrome.tsx's AvatarImage) is the person's round profile
  // picture, not album or playlist artwork, so it keeps object-cover.
  const AVATAR = /<AvatarImage\b|aspect-square size-full rounded-full object-cover/;

  it("no source file crops a cover (object-cover) or rounds one with rounded-md", () => {
    const files: string[] = [];
    const walk = (d: string) => {
      for (const n of readdirSync(d)) {
        const p = path.join(d, n);
        if (statSync(p).isDirectory()) walk(p);
        else if (/\.tsx$/.test(n)) files.push(p);
      }
    };
    walk(path.resolve(__dirname, "../src"));
    // Drop the avatar's lines, then look for object-cover anywhere else.
    const crop = files.filter((f) =>
      readFileSync(f, "utf8")
        .split("\n")
        .filter((line) => !AVATAR.test(line))
        .some((line) => line.includes("object-cover")),
    );
    expect(crop).toEqual([]);
    const md = files.filter((f) => /<img\b[^>]*rounded-md/.test(readFileSync(f, "utf8")));
    expect(md).toEqual([]);
  });
});
