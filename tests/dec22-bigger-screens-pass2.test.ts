// Bigger screens, pass 2 (Rem, Dec 22, 2026). Known answers from the real components rendered with
// react-dom/server, and from the sources where the behavior is CSS:
// - the playlist page's header: no owner id, no Listen on Spotify button, the track count and the
//   total length each on their own line, no separator dot;
// - the Playlists stats: one stat per row on the phone (flex-col), one row from sm up, no dots;
// - den.css: the app's root font-size grows from 1480 px and stops at 125%; the pill unit; the
//   24" column; Playlists 5 across on that column;
// - every px text size the phone keeps also has an sm: size in rem, so it grows on big screens.
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { copy, ESCAPED, re, unescape } from "./copy-text";

vi.mock("next/headers", () => ({ headers: async () => new Headers() }));
vi.mock("@/lib/auth", () => ({}));
vi.mock("next/navigation", () => ({
  notFound: () => {
    throw new Error("notFound");
  },
  usePathname: () => "/playlists",
  useRouter: () => ({ prefetch: () => {}, push: () => {} }),
}));
vi.mock("@/lib/require-user", () => ({ requirePageUser: async () => ({ uid: "ownerownerow" }) }));
vi.mock("@/lib/session", () => ({
  getSpotify: async () => {
    throw new Error("the cached playlist page called Spotify");
  },
}));
const OTHER = "31h5u756ubljenl4jsfevquyqbgby";
vi.mock("@/lib/db", () => ({
  forUser: (uid: string) => ({
    uid,
    getMeId: async () => "me-dec22",
    // 65 tracks of 4 min = 4h 20m.
    getPlaylistTracks: async () =>
      Array.from({ length: 65 }, (_, i) => ({ id: `t${i}`, uri: `spotify:track:t${i}`, title: `S${i}`, artist: "A", album: "B", albumImage: null, durationMs: 240000 })),
    getPlaylistSnapshot: async () => "snap",
    getStoredPlaylist: async (id: string) => ({ id, name: "Russian Classics", ownerId: OTHER, image: null, trackCount: 65 }),
  }),
}));
vi.mock("@/components/track-list", () => ({ TrackList: () => null }));
vi.mock("@/components/playlist-tracks-sync", () => ({ PlaylistTracksSync: () => null }));
vi.mock("@/components/sort-menu", () => ({ SortMenu: () => null }));
vi.mock("@/components/playlist-thumb", () => ({ PlaylistThumb: () => null }));
vi.mock("@/app/(app)/search-island", () => ({ SearchIsland: () => null }));
vi.mock("@/lib/tab-reset", () => ({ useTabReset: () => {} }));

const ROOT = path.resolve(__dirname, "..");
const read = (p: string) => readFileSync(path.join(ROOT, p), "utf8");

describe("Dec 22: the playlist page's header", () => {
  it("shows no owner id and no Listen on Spotify button; count and length on their own lines", async () => {
    const { default: Page } = await import("@/app/(app)/playlists/[id]/page");
    const html = renderToStaticMarkup(await Page({ params: Promise.resolve({ id: "p-dec22" }) }));
    expect(html).not.toContain(OTHER);
    // The cover carries the link back as an aria-label; no visible button text.
    expect(html.replace(new RegExp(String.raw`aria-label="${re(copy("SH20"))}"`, "g"), "")).not.toContain(copy("SH20"));
    const head = html.slice(html.indexOf("<h1"), html.indexOf("</h1>") + 400);
    const lines = [...head.matchAll(/<p\b[^>]*>([^<]*)<\/p>/g)].map((m) => m[1].replace(ESCAPED, unescape));
    expect(lines.slice(0, 2)).toEqual([copy("PD3", { n: 65 }), copy("SH51", { h: 4, m: 20 })]);
    expect(head).not.toContain("·");
  });
});

describe("Dec 22: the Playlists stats line", () => {
  it("stacks one stat per row on the phone, one row from sm up, with no separator dots", async () => {
    const { PlaylistsGrid } = await import("@/app/(app)/playlists/playlists-grid");
    const playlists = [{ id: "a", name: "A", image: null, trackCount: 3, ownerId: "me" }];
    const html = renderToStaticMarkup(createElement(PlaylistsGrid, { playlists: playlists as never, owned: 1, uniqueSongs: 6533 }));
    const h1 = html.match(/<h1 class="([^"]*)">([\s\S]*?)<\/h1>/)!;
    expect(h1[1].split(" ")).toEqual(expect.arrayContaining(["flex", "flex-col", "sm:flex-row"]));
    expect(h1[2]).not.toContain("·");
    const stats = h1[2].split('<span class="whitespace-nowrap">').slice(1).map((s) => s.replace(/<[^>]*>/g, "").replace(ESCAPED, unescape));
    expect(stats).toEqual([`1 ${copy("PL4")}`, `1 ${copy("PL5")}`, `6,533 ${copy("PL6")}`]);
  });

  it("uses no px arbitrary breakpoint (Tailwind v4 sorts min-[1900px] BEFORE lg:, so lg won)", () => {
    // Seen in the built CSS on Dec 22: min-[1900px]:grid-cols-5 came earlier in the file than
    // lg:grid-cols-4 and lost to it at 1920 px; min-[118.75rem] sorts after the rem breakpoints.
    for (const f of ["src/app/(app)/playlists/playlists-grid.tsx", "src/app/(app)/home/den-home.tsx"]) {
      expect(read(f)).not.toMatch(/\bmin-\[\d+(\.\d+)?px\]:/);
    }
  });

  it("goes 5 across on the 24\" column", () => {
    expect(read("src/app/(app)/playlists/playlists-grid.tsx")).toContain("lg:grid-cols-4 min-[118.75rem]:grid-cols-5");
  });
});

describe("Dec 22: den.css sizes the app by screen", () => {
  const den = read("src/app/(app)/den.css");
  it("grows the root font-size from 1480 px (a 13\" laptop stays 100%) and stops at 125%", () => {
    expect(den).toMatch(
      /@media \(min-width: 1480px\) \{\s*html:has\(#den-root\) \{[^}]*font-size: clamp\(100%, min\(calc\(100% \+ \(100vw - 1480px\) \/ 230\), calc\(100% \+ \(100vh - 760px\) \/ 125\)\), 125%\);/,
    );
    // Known answers for the ramp: 16 px + the smaller of (w - 1480) / 230 and (h - 760) / 125,
    // clamped to [16, 20]; h is the browser window's height.
    const px = (w: number, h: number) => Math.min(20, Math.max(16, 16 + Math.min((w - 1480) / 230, (h - 760) / 125)));
    expect(px(1470, 830)).toBe(16); // 13" laptop
    expect(px(1710, 1000)).toBe(17); // 15" laptop: width decides
    expect(px(1920, 970)).toBeCloseTo(17.68, 2); // 24" monitor: height decides, about 110%
    expect(px(2560, 1300)).toBe(20); // 27" monitor
    expect(px(2560, 950)).toBeCloseTo(17.52, 2); // 2560x1080 ultrawide: about 110%, not 125%
  });
  it("keeps the 72rem column on a 24\" monitor and defines the pill unit", () => {
    expect(den).toMatch(/@media \(min-width: 118\.75rem\) \{\s*#den-root \{\s*--container-5xl: 72rem;/);
    expect(den).toContain("--pill-u: min(1rem, calc(0.25rem + 13px));");
  });
});

describe("Dec 22: px text sizes the phone keeps also grow on big screens", () => {
  // Every class string (a "..." literal) in the signed-in app holding an unprefixed text-[Npx] must
  // also set an sm: text size, unless the element is phone-only (sm:hidden) or sits in the phone-only
  // action row (dock.tsx, inside <div className="sm:hidden">).
  const files: string[] = [];
  const walk = (d: string) => {
    for (const f of readdirSync(d)) {
      const p = path.join(d, f);
      if (statSync(p).isDirectory()) walk(p);
      else if (p.endsWith(".tsx")) files.push(p);
    }
  };
  walk(path.join(ROOT, "src/app/(app)"));
  walk(path.join(ROOT, "src/components"));
  const PHONE_ROW = "flex h-[44px] shrink-0 snap-start items-center";
  it("has no px-only text size left on a desktop-visible element", () => {
    const bad: string[] = [];
    for (const f of files) {
      for (const m of readFileSync(f, "utf8").matchAll(/"([^"\n]*(?:^|\s)text-\[\d+(?:\.\d+)?px\][^"\n]*)"/g)) {
        const cls = m[1];
        if (/(^|\s)sm:text-/.test(cls) || /(^|\s)sm:hidden(\s|$)/.test(cls) || cls.startsWith(PHONE_ROW)) continue;
        bad.push(`${path.relative(ROOT, f)}: ${cls.slice(0, 80)}`);
      }
    }
    expect(bad).toEqual([]);
  });
});
