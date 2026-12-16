// Lane 71028, finding 70992-1: every song menu carries "Listen on Spotify", a link to the song's
// open.spotify.com page in a new tab (COMMON.md:66-67), the playOnly menu of Home's day and search
// rows included. The real TrackContextMenu rendered with react-dom/server; the server actions are
// stubbed. No store, fetch or Spotify.
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("@/app/(app)/actions", () => ({
  addToQueueAction: async () => ({ ok: true }),
  playFromPlaylistAction: async () => ({ ok: true }),
  playTrackAction: async () => ({ ok: true }),
  removeFromPlaylistAction: async () => ({ ok: true }),
  saveToLikedAction: async () => ({ ok: true }),
}));

const track = {
  id: "4uLU6hMCjMI75M1A2tKUQC",
  title: "Song 71028",
  artist: "Artist 71028",
  uri: "spotify:track:4uLU6hMCjMI75M1A2tKUQC",
};

async function render(props: Record<string, unknown>): Promise<string> {
  const { TrackContextMenu } = await import("@/components/track-context-menu");
  return renderToStaticMarkup(
    createElement(TrackContextMenu, { track, x: 10, y: 10, onClose: () => {}, ...props }),
  );
}

/** Every <a> element whose text includes "Listen on Spotify", with its attributes. */
function spotifyLinks(html: string): Record<string, string>[] {
  const out: Record<string, string>[] = [];
  for (const m of html.matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a>/g)) {
    if (!m[2].includes("Listen on Spotify")) continue;
    const attrs: Record<string, string> = {};
    for (const a of m[1].matchAll(/([\w-]+)="([^"]*)"/g)) attrs[a[1]] = a[2];
    out.push(attrs);
  }
  return out;
}

function expectOneLink(html: string) {
  const links = spotifyLinks(html);
  expect(links).toHaveLength(1);
  expect(links[0].href).toBe(`https://open.spotify.com/track/${track.id}`);
  expect(links[0].target).toBe("_blank");
  expect(links[0].rel?.split(" ").sort()).toEqual(["noopener", "noreferrer"]);
}

describe("70992-1: Listen on Spotify on every song menu", () => {
  it("a playlist row's menu links the song on Spotify", async () => {
    expectOneLink(await render({ removeFrom: { playlistId: "p71028", position: 0 } }));
  });

  it("a plain menu (no flags) links the song on Spotify", async () => {
    expectOneLink(await render({}));
  });

  it("Home's playOnly menu (day and search rows) links the song on Spotify", async () => {
    const html = await render({ withPlay: true, playOnly: true, playFrom: [{ id: "p1", name: "Mix" }] });
    expect(html).not.toContain("Save to Liked Songs");
    expectOneLink(html);
  });
});
