// Lane 70806 (hand mutants over chrome.tsx, since b13000c1). b13000c1 made the avatar's fallback
// letter the display name's first code point "so a name opening with an emoji shows that emoji,
// not a lone surrogate". An emoji of more than one code point is still cut: a flag is two regional
// indicators, a skin-tone emoji carries a modifier, a ZWJ sequence joins several. Array.from(name)[0]
// keeps only the first, so "🇰🇬 Rem" shows a lone regional indicator. Taking the first grapheme
// (Intl.Segmenter) keeps each whole.
//
// The real DenChrome rendered with react-dom/server, as tests/lane8570-avatar-initial does.
// Stubbed: next/navigation, the logout action, the now-playing chip and its context.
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

async function fallbackFor(name: string): Promise<string> {
  const { DenChrome } = await import("@/app/(app)/chrome");
  const { UserProvider } = await import("@/components/user-context");
  const html = renderToStaticMarkup(
    createElement(UserProvider, { uid: "u70806aaaaaa" } as Parameters<typeof UserProvider>[0], createElement(DenChrome, { name, image: null })),
  );
  const m = html.match(/data-slot="avatar-fallback"[^>]*>([^<]*)</);
  if (!m) throw new Error("no avatar-fallback in the chrome's markup");
  return m[1];
}

describe("70806: the avatar keeps a many-code-point emoji whole", () => {
  it("a flag, a skin-tone emoji and a ZWJ sequence each show whole", async () => {
    expect(await fallbackFor("🇰🇬 Rem")).toBe("🇰🇬");
    expect(await fallbackFor("👍🏽 Rem")).toBe("👍🏽");
    expect(await fallbackFor("👩‍💻 Rem")).toBe("👩‍💻");
  });

  it("controls: a one-code-point emoji, an ASCII name and an empty name", async () => {
    expect(await fallbackFor("🎧 Rem")).toBe("🎧");
    expect(await fallbackFor("rem")).toBe("R");
    expect(await fallbackFor("")).toBe("");
  });

  // Lane 70876 pins today's blank-circle results: whether an empty or space-led name shows a letter
  // or "?" is Rem's open call (7900-2), so the grapheme fix keeps them exactly (no trim, no fallback).
  it("an empty, a space-led and an all-space name keep today's result", async () => {
    expect(await fallbackFor("")).toBe("");
    expect(await fallbackFor(" Rem")).toBe(" ");
    expect(await fallbackFor("   ")).toBe(" ");
  });

  // Lane 71374 (finding 70879-1): a browser without Intl.Segmenter (Next 16 targets Firefox 111)
  // falls back to the first code point instead of throwing during hydration.
  it("without Intl.Segmenter the first code point shows, with no throw", async () => {
    vi.stubGlobal("Intl", { ...Intl, Segmenter: undefined });
    try {
      expect(await fallbackFor("🇰🇬 Rem")).toBe("🇰");
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
