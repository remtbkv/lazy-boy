// Lane 72781 (Rem, Dec 24, 2026, reversing Dec 22 and 23): Spotify's logo is in the app header, on every page, and
// nowhere else but in phone search while it hides that header (Playlists' half: lane72785-playlists-search-logo). Known answers from Spotify's design
// guidelines: the full logo at least 70px wide, the icon at least 21px, half the icon's height clear around it. The
// geometry (centered, no overlap at 360 to 1920 px, the cards' padding) was measured in a browser on the lane's build;
// here the markup and the CSS that produce it.
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

const np = vi.hoisted(() => ({ playing: null as unknown }));
vi.mock("@/components/now-playing-context", () => ({ useNowPlaying: () => ({ ...np, toggle: async () => ({ ok: true }) }) }));
const { SpotifyMark } = await import("@/components/spotify-mark");
const { NowPlaying } = await import("@/components/now-playing");
const { SPOTIFY_ICON_PX } = await import("@/lib/spotify-brand");

const ROOT = path.join(__dirname, "..");
const src = (p: string) => readFileSync(path.join(ROOT, p), "utf8");
const mark = (header: boolean) => renderToStaticMarkup(createElement(SpotifyMark, { header }));
const TRACK = { id: "4uLU6hMCjMI75M1A2tKUQC", title: "Song", artist: "Artist", albumImage: "https://i.scdn.co/image/a", album: "Album" };

describe("72781: the logo", () => {
  it("in the header: the full logo from 768px, the icon below, each at its minimum size or more", () => {
    const h = mark(true);
    expect(h).toMatch(/<source media="\(min-width: 48rem\)" srcSet="\/spotify-logo-white\.svg"/);
    expect(h).toContain('src="/spotify-icon-white.svg"');
    expect(h).toContain("--logo-w:max(70px, 4.375rem)");
    // The icon's circle is 218.7 of its file's 236.05 units.
    expect((SPOTIFY_ICON_PX * 218.7) / 236.05).toBeGreaterThanOrEqual(21);
  });
  it("over search: the full logo, its height held before the file loads", () => {
    expect(mark(false)).toMatch(/<img src="\/spotify-logo-white\.svg" width="823" height="225"/);
    expect(mark(false)).not.toContain("spotify-icon-white");
  });
  it("links to the playing song, and to Spotify when nothing plays", () => {
    np.playing = null;
    expect(mark(true)).toContain('href="https://open.spotify.com"');
    np.playing = { track: TRACK, isPlaying: true, progressMs: 0, durationMs: 1000 };
    expect(mark(true)).toContain(`href="https://open.spotify.com/track/${TRACK.id}"`);
  });
});

describe("72781: where the logo is", () => {
  it("the header, once, and phone search, only while it hides that one; no page or other component", () => {
    const at = readdirSync(path.join(ROOT, "src"), { recursive: true, encoding: "utf8" })
      .filter((f) => f.endsWith(".tsx"))
      .flatMap((f) => (src(`src/${f}`).match(/<SpotifyMark\b/g) ?? []).map(() => f))
      .sort();
    expect(at).toEqual(["app/(app)/chrome.tsx", "app/(app)/home/den-home.tsx", "app/(app)/search-island.tsx"]);
    expect(src("src/app/(app)/home/den-home.tsx")).toMatch(/<div className=\{searchMode \? "flex shrink-0 justify-end" : "hidden"\}>\s*<SpotifyMark \/>\s*<\/div>/);
  });
  it("sits between the tabs and the playing song, centered from sm up", () => {
    const c = src("src/app/(app)/chrome.tsx");
    const [nav, slot, song] = [c.indexOf("</nav>"), c.indexOf('data-logo-slot="" className="flex flex-1 justify-end sm:justify-center"'), c.indexOf("<NowPlaying />")];
    expect(nav).toBeGreaterThan(0);
    expect(slot).toBeGreaterThan(nav);
    expect(song).toBeGreaterThan(slot);
  });
  it("does not move when a song starts or stops: the chip's width is held without one", () => {
    expect(src("src/app/(app)/den.css")).toMatch(/min-width: calc\(var\(--np-text\) \+ 4\.25rem\)/);
  });
});

describe("72781: nothing drawn around the playing song's cover", () => {
  for (const isPlaying of [true, false])
    it(isPlaying ? "playing" : "paused", () => {
      np.playing = { track: TRACK, isPlaying, progressMs: 0, durationMs: 1000 };
      const h = renderToStaticMarkup(createElement(NowPlaying));
      const [, chip, wrap, img] = h.match(/<a [^>]*class="([^"]*)"[^>]*><span class="([^"]*)"><img [^>]*class="([^"]*)"/)!;
      expect(wrap).toBe("np-swap flex shrink-0");
      expect(img).not.toMatch(/\b(border|ring|shadow|outline|bg-)/);
      // The one ring is the keyboard's, in the neutral selection color.
      expect(chip.split(" ").filter((c) => /(border|ring|shadow|outline|bg-)/.test(c))).toEqual(["outline-none", "focus-visible:ring-2", "focus-visible:ring-[var(--bamboo)]"]);
    });
  it("den.css has no ring for it", () => expect(src("src/app/(app)/den.css")).not.toMatch(/np-live|lb-np-pulse/));
});

describe("72781: a playlist card's last line", () => {
  it("has no leading of its own under it, and the link icon is centered on it", () => {
    const g = src("src/app/(app)/playlists/playlists-grid.tsx");
    expect(g).toContain('<p className="mt-0.5 pr-7 text-xs leading-none whitespace-nowrap');
    // 1px border + p-3 (0.75) + half the 0.75rem line (0.375) - half the 1.75rem link (0.875) = 1px + 0.25rem.
    expect(g).toContain("bottom-[calc(1px+0.25rem)]");
  });
});
