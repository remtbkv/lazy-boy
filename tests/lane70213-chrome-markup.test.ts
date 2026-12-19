// Lane 70213 (hand mutants over the app chrome). The real DenChrome rendered with react-dom/server,
// as tests/lane8570-avatar-initial does: which tab reads as active on a playlist's own page, and
// which panda shows for a paused song. Stubbed: next/navigation, the logout action, the now-playing
// chip and its context. No store, fetch or Spotify.
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ pathname: "/home", playing: null as null | { isPlaying: boolean } }));

vi.mock("next/navigation", () => ({
  usePathname: () => h.pathname,
  useRouter: () => ({ prefetch: () => {}, push: () => {} }),
}));
vi.mock("@/app/(app)/actions", () => ({ logout: async () => {} }));
vi.mock("@/components/now-playing", () => ({ NowPlaying: () => null }));
vi.mock("@/components/now-playing-context", () => ({ useNowPlaying: () => ({ playing: h.playing }) }));

async function render(pathname: string, playing: null | { isPlaying: boolean } = null): Promise<string> {
  h.pathname = pathname;
  h.playing = playing;
  const { DenChrome } = await import("@/app/(app)/chrome");
  const { UserProvider } = await import("@/components/user-context");
  return renderToStaticMarkup(
    createElement(UserProvider, { uid: "u70213aaaaaa" } as Parameters<typeof UserProvider>[0], createElement(DenChrome, { name: "Rem", image: null })),
  );
}

/** The class of the nav link to `href`. */
function tabClass(html: string, href: string): string {
  const m = html.match(new RegExp(`<a class="([^"]*)" href="${href}">[A-Z]`));
  if (!m) throw new Error(`no tab link to ${href}`);
  return m[1];
}

describe("70213: chrome.tsx active tab", () => {
  it("on a playlist's own page the Playlists tab is the active one", async () => {
    const html = await render("/playlists/37i9dQZF1DXcBWIGoYBM5M");
    expect(tabClass(html, "/playlists")).not.toContain("text-muted-foreground");
    expect(tabClass(html, "/home")).toContain("text-muted-foreground");
  });

  it("control: on /usage (no tab of its own) Home reads as active", async () => {
    const html = await render("/usage");
    expect(tabClass(html, "/home")).not.toContain("text-muted-foreground");
    expect(tabClass(html, "/playlists")).toContain("text-muted-foreground");
  });
});

describe("70213: chrome.tsx panda follows playback, not the chip", () => {
  it("a paused song shows the sleeping panda", async () => {
    expect(await render("/home", { isPlaying: false })).toContain("den-panda-asleep");
  });

  it("control: a playing song wakes it, nothing at all sleeps it", async () => {
    expect(await render("/home", { isPlaying: true })).toContain("den-panda-awake");
    expect(await render("/home", null)).toContain("den-panda-asleep");
  });
});
