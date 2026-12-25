// Lane 71030, finding 70992-4: every phone control has a 44px tap target even when it draws smaller
// (COMMON.md:42-43). den.css sets the phone root to 85%, so a rem class such as `h-11` is 37.4px
// there: the hit areas are px. The real components rendered with react-dom/server; stubbed are
// next/navigation, the server actions, the now-playing context, the playlists sync, and React's
// useSyncExternalStore for the search island (its server snapshot is "not a phone", which never
// renders Leave search). No store, fetch or Spotify.
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { copy, html as escaped } from "./copy-text";

const h = vi.hoisted(() => ({ phone: false }));

vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  return {
    ...actual,
    useSyncExternalStore: ((...a: Parameters<typeof actual.useSyncExternalStore>) =>
      h.phone ? true : actual.useSyncExternalStore(...a)) as typeof actual.useSyncExternalStore,
  };
});
vi.mock("next/navigation", () => ({
  usePathname: () => "/home",
  useRouter: () => ({ prefetch: () => {}, push: () => {} }),
}));
vi.mock("@/app/(app)/actions", () => ({
  logout: async () => {},
  mergeAction: async () => ({ ok: true }),
  resumePlaylistAction: async () => ({ ok: true }),
  saveCompareDiffAction: async () => ({ ok: true }),
  saveQueueAction: async () => ({ ok: true }),
  startCleanAction: async () => ({ ok: true }),
  subtractPreviewAction: async () => ({ ok: true }),
}));
vi.mock("@/components/playlists-sync", () => ({ PlaylistsSync: () => null }));
vi.mock("@/components/now-playing-context", () => ({
  useNowPlaying: () => ({
    playing: {
      track: { id: "t71030", title: "Song 71030", artist: "Artist 71030", albumImage: "https://i.scdn.co/image/x" },
      isPlaying: true,
      progressMs: 1000,
      durationMs: 200000,
    },
    toggle: async () => ({ ok: true }),
    playOptimistic: () => {},
  }),
}));

/** The class attribute of the first element whose opening tag matches `attr` (e.g. `aria-label="Clear search"`). */
function classOf(html: string, attr: string): string[] {
  const tag = html.split("<").find((t) => t.includes(attr));
  if (!tag) throw new Error(`no element with ${attr}`);
  const m = tag.match(/class="([^"]*)"/);
  if (!m) throw new Error(`element with ${attr} has no class`);
  return m[1].split(/\s+/);
}

async function renderChrome(): Promise<string> {
  const { DenChrome } = await import("@/app/(app)/chrome");
  const { UserProvider } = await import("@/components/user-context");
  return renderToStaticMarkup(
    createElement(UserProvider, { uid: "u71030aaaaaa" } as Parameters<typeof UserProvider>[0], createElement(DenChrome, { name: "Rem", image: null })),
  );
}

describe("70992-4: dock pills (dock.tsx)", () => {
  it("each phone action pill is 44px tall in px, not the rem h-11 (37.4px at the 85% root)", async () => {
    const { ActionDock } = await import("@/app/(app)/home/dock");
    const { UserProvider } = await import("@/components/user-context");
    const html = renderToStaticMarkup(
      createElement(
        UserProvider,
        { uid: "u71030aaaaaa" } as Parameters<typeof UserProvider>[0],
        createElement(ActionDock, { playlists: [], backupPref: false, syncedAt: null }),
      ),
    );
    const pills = html.split("<button").filter((t) => t.includes("snap-start"));
    expect(pills).toHaveLength(5);
    for (const p of pills) {
      const cls = p.match(/class="([^"]*)"/)![1].split(/\s+/);
      expect(cls).toContain("h-[44px]");
      expect(cls).not.toContain("h-11");
    }
  });
});

describe("70992-4: header controls (chrome.tsx, now-playing.tsx)", () => {
  it("each nav tab has a 44px minimum height on the phone", async () => {
    const html = await renderChrome();
    for (const href of ["/home", "/playlists", "/friends"]) {
      const m = html.match(new RegExp(`<a class="([^"]*)" href="${href}">[A-Z]`));
      expect(m, href).not.toBeNull();
      const cls = m![1].split(/\s+/);
      expect(cls).toContain("min-h-[44px]");
      expect(cls).toContain("items-center");
    }
  });

  it("the panda link pads its 30.6px mark out to 44.6px without moving it", async () => {
    const cls = classOf(await renderChrome(), `aria-label="${escaped(copy("SH1"))}"`);
    expect(cls).toEqual(expect.arrayContaining(["p-[7px]", "-m-[7px]"]));
    expect(cls).toEqual(expect.arrayContaining(["sm:p-0", "sm:m-0"]));
  });

  it("the now-playing chip is a 44px square on the phone", async () => {
    const cls = classOf(await renderChrome(), `aria-label="${escaped(copy("SH8", { title: "Song 71030", artist: "Artist" }).split("Artist")[0])}`);
    expect(cls).toEqual(expect.arrayContaining(["min-h-[44px]", "min-w-[44px]", "-m-[2.5px]", "justify-center"]));
  });
});

describe("70992-4: search island (search-island.tsx)", () => {
  async function renderIsland(): Promise<string> {
    const { SearchIsland } = await import("@/app/(app)/search-island");
    h.phone = true;
    try {
      return renderToStaticMarkup(
        createElement(SearchIsland, { query: "abc", onQuery: () => {}, stayDocked: true, placeholder: "Search" }),
      );
    } finally {
      h.phone = false;
    }
  }

  it("Clear has a 44px minimum hit area", async () => {
    const cls = classOf(await renderIsland(), `aria-label="${escaped(copy("SH9"))}"`);
    expect(cls).toEqual(expect.arrayContaining(["min-h-[44px]", "min-w-[44px]"]));
  });

  it("Leave search has a 44px minimum hit area", async () => {
    const cls = classOf(await renderIsland(), `aria-label="${escaped(copy("SH10"))}"`);
    expect(cls).toEqual(expect.arrayContaining(["min-h-[44px]", "min-w-[44px]"]));
  });
});
