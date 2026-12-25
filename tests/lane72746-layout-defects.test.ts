// Lane 72746: layout defects measured in headless Chromium at 360, 390, 430 and 1440 px on a build with invented
// rows. The repo's tests have no browser, so each case renders the markup (or reads the class where the component
// needs hooks) and pins what the geometry depends on. The numbers are the ones measured before the fix.
import fs from "node:fs";
import path from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { TouchScrubber } from "@/components/touch-scrubber";

const read = (p: string) => fs.readFileSync(path.resolve(__dirname, "../src", p), "utf8");
const REM = (cls: string) => Number(cls.match(/^(?:h|w)-(?:\[([\d.]+)rem\]|([\d.]+))$/)?.slice(1).map((v, i) => (v ? Number(v) * (i ? 0.25 : 1) : 0)).find(Boolean));

describe("72746: what loads late does not move the page", () => {
  it("the logo's box has the drawing's own shape before the file arrives (login moved 80 px, sign-up 62)", () => {
    const [, w, h] = fs.readFileSync(path.resolve(__dirname, "../public/lazyboy-recliner.svg"), "utf8").match(/viewBox="0 0 (\d+) (\d+)"/)!.map(Number);
    for (const file of ["app/(auth)/login/page.tsx", "app/signup-screens.tsx"]) {
      const cls = read(file).match(/className="mx-auto ([^"]+)"/)![1].split(" ");
      const height = REM(cls.find((c) => c.startsWith("h-"))!);
      const width = REM(cls.find((c) => c.startsWith("w-"))!);
      expect(width / height, file).toBeCloseTo(w / h, 2);
    }
  });

  it("the day strip's handle keeps its height before it is measured (the song list dropped 7 px on a phone)", () => {
    const h = renderToStaticMarkup(createElement(TouchScrubber, { scrollerRef: { current: null }, className: "mx-1" }));
    expect(h).toBe('<div aria-hidden="true" class="h-2 sm:hidden mx-1"></div>');
    // The measured track is the same height.
    expect(read("components/touch-scrubber.tsx")).toContain('cn("relative h-2 touch-none select-none sm:hidden", className)');
  });

  it("a dock sheet opened before the playlists land already has its full height (it grew 374 px on a phone)", () => {
    const dock = read("app/(app)/home/dock.tsx");
    const max = dock.match(/dock-surface relative flex outline-none max-h-\[(\d+dvh)\]/)![1];
    expect(dock).toContain(`<p className="min-h-[${max}] px-5 py-6 text-sm text-muted-foreground">{home("HM18")}</p>`);
  });

  it("Home is locked to the window from its first paint, not once the JavaScript runs (2,454 to 2,656 px too tall)", () => {
    expect(read("app/(app)/den.css")).toMatch(/#den-root:has\(\[data-den-lock\]\),\s*#den-root\.den-locked \{\s*height: 100dvh;\s*overflow: hidden;/);
    expect(read("app/(app)/home/page.tsx")).toContain('<main data-den-lock=""');
    // Only Home: the other pages scroll.
    for (const p of ["playlists/page.tsx", "playlists/[id]/page.tsx", "friends/page.tsx"]) expect(read(`app/(app)/${p}`)).not.toContain("data-den-lock");
  });
});

describe("72746: the loading shells hold the page's own heights", () => {
  const shell = async (m: Promise<{ default: () => unknown }>) => renderToStaticMarkup(createElement((await m).default as () => React.ReactElement));

  it("Home: one row of pills at the dock's height, the page's gaps and top padding (the list moved 36 to 73 px)", async () => {
    const h = await shell(import("@/app/(app)/home/loading"));
    expect(h).toContain("pt-5");
    expect(h).toContain("gap-4 sm:gap-6");
    expect(h).not.toContain("flex-wrap");
    expect(h).toContain("h-[44px] w-28 shrink-0");
  });

  it("Playlists: three stat lines on a phone (the grid moved 47 px)", async () => {
    const h = await shell(import("@/app/(app)/playlists/loading"));
    expect(h).toContain("h-[71px]");
    expect((h.match(/sm:hidden/g) ?? []).length).toBe(2);
  });

  it("a playlist: the sort row and the column header are there, in the route's shell and the cold list's (the first song moved about 70 px)", async () => {
    const h = await shell(import("@/app/(app)/playlists/[id]/loading"));
    expect(h).toContain("h-7 items-center justify-end");
    expect(h).toContain("h-[2.0625rem] border-b");
    expect(read("app/(app)/playlists/[id]/page.tsx")).toContain("<Suspense fallback={<TracksSkeleton />}>");
  });
});

describe("72746: text is not cut or wrapped where it should not be", () => {
  it("Home's Last played header keeps to one line (it wrapped and the table dropped 17 px)", () => {
    const th = read("app/(app)/home/den-home.tsx").match(/<th className="([^"]+)">\s*<SortHead\s+k="recent"/)![1].split(" ");
    expect(th).toEqual(expect.arrayContaining(["whitespace-nowrap", "[&>button]:-ml-6"]));
  });

  it("a long playlist name is clipped before the dot, so its ellipsis never touches the time (0 px apart)", () => {
    expect(read("app/(app)/home/den-home.tsx")).toMatch(/<span className="truncate">\{phoneFact\}<\/span>\s*<span className="shrink-0">&nbsp;·&nbsp;<\/span>/);
  });

  it("the phone's search field gets the gaps around its 44px buttons (54 px wide at 360)", () => {
    const src = read("app/(app)/search-island.tsx");
    // Each button by its label in lib/copy/shell.ts: SH9 is Clear search, SH10 Leave search.
    const cls = (label: string) => src.slice(src.indexOf(`aria-label={shell("${label}")}`)).match(/className="([^"]*min-w-\[44px\][^"]*)"/)![1].split(" ");
    expect(cls("SH9")).toContain("max-sm:-mx-2");
    // Its right only: on Playlists it sits beside Clear, whose margin already takes the gap between them.
    expect(cls("SH10")).toContain("max-sm:-mr-2");
    expect(cls("SH10")).not.toContain("max-sm:-mx-2");
  });

  it("a song menu label wider than the menu ends in an ellipsis (52 to 122 px were cut off)", () => {
    expect(read("components/track-context-menu.tsx")).toContain('<span className="truncate">{label}</span>');
  });
});
