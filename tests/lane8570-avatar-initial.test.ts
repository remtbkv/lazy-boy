// Lane 8570, finding 7900-1 (from lane 7900's audit of /kbtest and the avatar), case ported from
// that audit's test.
//
// 7900-1: the account avatar's fallback letter (chrome.tsx AccountMenu, its only call site) was
// `name.charAt(0)`, one UTF-16 code unit, so a display name opening with an emoji or any other
// astral character rendered half a surrogate pair, which a browser paints as U+FFFD. The letter
// now takes the first code point. The fallback is what shows with no profile picture, a failed
// one, and on every server render (Base UI's Avatar mounts the <img> only once it has loaded).
//
// The audit's 7900-2 case (an empty or space-led name gives a blank circle) is PLAUSIBLE and left
// to Rem; the empty name here only holds that the render still succeeds with the blank it gave
// before.
//
// The repo has no DOM test environment, so the real DenChrome is rendered with react-dom/server.
// Real: DenChrome, AccountMenu, components/ui/avatar.tsx, Base UI's Avatar, the dropdown trigger.
// Stubbed: next/navigation, the logout server action, the now-playing chip and its context. No
// store, fetch or Spotify.
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("next/navigation", () => ({
  usePathname: () => "/home",
  useRouter: () => ({ prefetch: () => {}, push: () => {} }),
}));
vi.mock("@/app/(app)/actions", () => ({ logout: async () => {} }));
vi.mock("@/components/now-playing", () => ({ NowPlaying: () => null }));
vi.mock("@/components/now-playing-context", () => ({ useNowPlaying: () => ({ playing: null }) }));

async function fallbackFor(name: string, image: string | null = null): Promise<string> {
  const { DenChrome } = await import("@/app/(app)/chrome");
  const { UserProvider } = await import("@/components/user-context");
  const html = renderToStaticMarkup(
    createElement(UserProvider, { uid: "u-test" } as Parameters<typeof UserProvider>[0], createElement(DenChrome, { name, image })),
  );
  const m = html.match(/data-slot="avatar-fallback"[^>]*>([^<]*)</);
  if (!m) throw new Error("no avatar-fallback in the chrome's markup");
  return m[1];
}

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

describe("avatar fallback letter (chrome.tsx AccountMenu)", () => {
  it("7900-1: a name opening with an emoji keeps the whole character", async () => {
    const got = await fallbackFor("🎧 Rem");
    expect(LONE_SURROGATE.test(got), `fallback text ${JSON.stringify(got)}`).toBe(false);
    expect(got).toBe("🎧");
  });

  it("controls: a plain ASCII name, with and without a picture, and a non-Latin one", async () => {
    expect(await fallbackFor("rem")).toBe("R");
    expect(await fallbackFor("rem", "https://i.scdn.co/image/x")).toBe("R");
    expect(await fallbackFor("민수")).toBe("민");
  });

  it("an empty name still renders, with the blank it gave before", async () => {
    expect(await fallbackFor("")).toBe("");
  });
});
