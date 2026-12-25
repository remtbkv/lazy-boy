// Lane 71028, finding 70992-1: every song menu carries "Listen on Spotify", a link to the song's
// open.spotify.com page in a new tab (COMMON.md:66-67), the playOnly menu of Home's day and search
// rows included. The real TrackContextMenu rendered with react-dom/server; the server actions are
// stubbed. No store, fetch or Spotify.
// Lane 71044, finding 71035-1: the link also carries the menu's item classes (the phone hit area) and
// its onClick is the menu's onClose; the close test calls the component as a function with React's
// hooks stubbed, the harness of tests/lane70228-track-menu-action-targets.test.ts (no test DOM).
// Lane 71302, findings 71257-1, 71257-2 and 71257-3: the link has a display class, the playOnly menu offers no Share, and every menu ends with the link.
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { copy, html as escaped, re } from "./copy-text";

vi.mock("@/components/user-context", () => ({ useUid: () => "aaaaaaaaaaaa" }));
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
    if (!m[2].includes(escaped(copy("SH20")))) continue;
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
  // A full-width padded row like the other items, not an inline text-height link (71035-1).
  expect(links[0].class?.split(" ")).toEqual(expect.arrayContaining(["w-full", "px-2.5", "py-2"]));
  // w-full and py-2 size only a block-level box, and the menu container is not a flex parent (71257-1).
  const cls = links[0].class?.split(/\s+/) ?? [];
  expect(cls.some((c) => c === "flex" || c === "block" || c === "grid")).toBe(true);
  // Every menu ends with Listen on Spotify, ARCHITECTURE.md (71257-3).
  expect(html.endsWith(`${escaped(copy("SH20"))}</a></div>`)).toBe(true);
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
    expect(html).not.toContain(escaped(copy("SH33")));
    // No Share on the playOnly menu, track-context-menu.tsx:72 (71257-2); control: a full menu offers it.
    expect(html).not.toMatch(new RegExp(String.raw`>${re(escaped(copy("SH39")))}</span></button>`));
    expect(await render({})).toMatch(new RegExp(String.raw`>${re(escaped(copy("SH39")))}</span></button>`));
    expectOneLink(html);
  });
});

type El = { type?: unknown; props?: Record<string, unknown> & { children?: unknown } };
function findAnchor(node: unknown): El | null {
  if (!node || typeof node !== "object") return null;
  if (Array.isArray(node)) {
    for (const n of node) {
      const hit = findAnchor(n);
      if (hit) return hit;
    }
    return null;
  }
  const el = node as El;
  if (el.type === "a") return el;
  return findAnchor(el.props?.children);
}

describe("71035-1: tapping Listen on Spotify closes the menu", () => {
  // The hook stubs are scoped to this test, so the markup tests above render with real React.
  afterEach(() => {
    vi.doUnmock("react");
    vi.doUnmock("@/components/now-playing-context");
    vi.resetModules();
  });

  it("the link's onClick calls the menu's onClose once", async () => {
    vi.resetModules();
    vi.doMock("react", async (orig) => {
      const real = await orig<typeof import("react")>();
      return {
        ...real,
        useTransition: () => [false, () => {}],
        useEffect: () => {},
        useLayoutEffect: () => {},
        useRef: (v: unknown) => ({ current: v }),
        useState: (v: unknown) => [v, () => {}],
      };
    });
    vi.doMock("@/components/now-playing-context", () => ({
      useNowPlaying: () => ({ playing: null, playOptimistic: () => {}, refresh: () => {} }),
    }));
    const { TrackContextMenu } = await import("@/components/track-context-menu");
    let closed = 0;
    const el = TrackContextMenu({
      track,
      x: 10,
      y: 10,
      onClose: () => void closed++,
    } as unknown as Parameters<typeof TrackContextMenu>[0]);
    const link = findAnchor(el);
    expect(link?.props?.href).toBe(`https://open.spotify.com/track/${track.id}`);
    expect(link?.props?.onClick).toBeTypeOf("function");
    (link!.props!.onClick as () => void)();
    expect(closed).toBe(1);
  });
});
