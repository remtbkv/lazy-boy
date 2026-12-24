// Lane 71029, finding 70992-3. COMMON.md:237-238: "A long-press on any phone row never selects text
// (`user-select: none`, `-webkit-touch-callout: none` on rows, Home and playlist pages alike)." Home's
// day rows do this (den-home.tsx, Rem 2026-08-13): `select-none sm:select-text` on the text and
// `[-webkit-touch-callout:none]` on the row cell. The playlist page's rows opted back into selection
// with a bare `select-text` (track-list.tsx title, artist, album) and no callout rule, and so did
// Home's search result rows (ArtistResult, SongResult).
//
// The playlist row is rendered to markup (react-dom/server, no DOM). Home's result rows are
// unexported components inside den-home.tsx, so their classes are read from the source.
// Lane 71317 landed lane 71255's per-line cases (finding 71255-6): each result text line holds both classes.
import { readFileSync } from "node:fs";
import path from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/toast", () => ({ toast: { success: () => {}, error: () => {} } }));
vi.mock("@/components/user-context", () => ({ useUid: () => "u71029" }));
vi.mock("@/components/now-playing-context", () => ({
  useNowPlaying: () => ({ playing: null, playOptimistic: () => {}, refresh: () => {}, toggle: async () => ({ ok: true }) }),
}));
vi.mock("@/app/(app)/actions", () => {
  const ok = async () => ({ ok: true });
  return {
    addToQueueAction: ok,
    playFromPlaylistAction: ok,
    playTrackAction: ok,
    removeFromPlaylistAction: ok,
    saveToLikedAction: ok,
    playPlaylistTrackAction: ok,
    trackMenuAction: ok,
  };
});

const { TrackList } = await import("@/components/track-list");

const TRACK = {
  id: "t71029",
  uri: "spotify:track:t71029",
  title: "Row Title",
  artist: "Row Artist",
  album: "Row Album",
  albumImage: null,
  durationMs: 200000,
  addedAt: "2026-12-01T00:00:00Z",
};

// The class attribute of the element whose text content starts right after it.
function classOf(html: string, text: string): string {
  const re = new RegExp(`class="([^"]*)"[^>]*>${text}<`);
  const m = html.match(re);
  if (!m) throw new Error(`no element holding ${text}`);
  return m[1];
}

const PHONE = ["select-none", "sm:select-text"];

describe("70992-3: a long-press on a playlist row selects no text on the phone", () => {
  const html = renderToStaticMarkup(
    createElement(TrackList, { tracks: [TRACK] as never, duplicatePositions: [] }),
  );

  it.each([["title", "Row Title"], ["artist", "Row Artist"], ["album", "Row Album"]])(
    "the %s cell is select-none below sm and selectable from sm",
    (_n, text) => {
      const cls = classOf(html, text).split(/\s+/);
      for (const c of PHONE) expect(cls).toContain(c);
      expect(cls).not.toContain("select-text");
    },
  );

  it("the row turns the touch callout off", () => {
    const row = html.match(/<li[^>]*id="t-t71029"[^>]*><div class="([^"]*)"/);
    expect(row?.[1].split(/\s+/)).toContain("[-webkit-touch-callout:none]");
  });
});

describe("70992-3: Home's search result rows match the day rows", () => {
  const src = readFileSync(path.resolve(__dirname, "../src/app/(app)/home/den-home.tsx"), "utf8");
  const body = (name: string) => {
    const start = src.indexOf(`function ${name}(`);
    expect(start).toBeGreaterThan(-1);
    const end = src.indexOf("\nfunction ", start + 1);
    return src.slice(start, end === -1 ? undefined : end);
  };

  it.each(["ArtistResult", "SongResult"])("%s: callout off on the row, no bare select-text", (name) => {
    const b = body(name);
    const button = b.match(/<button[\s\S]*?className="([^"]*)"/);
    expect(button?.[1].split(/\s+/)).toContain("[-webkit-touch-callout:none]");
    const classes = [...b.matchAll(/className="([^"]*)"/g)].map((m) => m[1].split(/\s+/));
    const selectable = classes.filter((c) => c.includes("sm:select-text"));
    expect(selectable.length).toBeGreaterThan(0);
    for (const c of classes) {
      expect(c).not.toContain("select-text");
      if (c.includes("sm:select-text")) expect(c).toContain("select-none");
    }
  });

  // Lane 71255, finding 71255-6, landed by lane 71317: the case above passes while SongResult keeps one
  // selectable line, so each text line holds both classes on its own.
  it.each([
    ["ArtistResult artist", "{group.artist}"],
    ["SongResult name", "{name}"],
    ["SongResult artist", "{artist}"],
  ])("%s: select-none on the phone and selectable from sm", (_n, holder) => {
    const res = src.slice(src.indexOf("function ArtistResult("));
    const m = res.match(new RegExp(`<p className="([^"]*)">${holder.replace(/[{}.]/g, "\\$&")}</p>`));
    expect(m).not.toBeNull();
    const cls = m![1].split(/\s+/);
    expect(cls).toContain("select-none");
    expect(cls).toContain("sm:select-text");
  });
});
