// Lane 71794, Spotify-terms change 71779 C1: the (app) header carries Spotify's logo, so every page
// that shows Spotify data attributes it (Developer Policy II.4, II.5; Design guidelines "Attribution":
// "you must always attribute content from Spotify with the logo"). Known answers, from the real
// DenChrome rendered with react-dom/server: one attribution link labelled "Open Spotify"; inside it
// Spotify's full logo (/spotify-logo-white.svg) at 70px, the guidelines' minimum, and the icon
// (/spotify-icon-white.svg) at 21px for the phone; the link goes to the playing song on Spotify, or
// to open.spotify.com when nothing plays; and it sits outside the now-playing chip, so never on art.
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const np = vi.hoisted(() => ({ playing: null as null | { track: { id: string; title: string; artist: string }; isPlaying: boolean } }));

vi.mock("next/navigation", () => ({
  usePathname: () => "/home",
  useRouter: () => ({ prefetch: () => {}, push: () => {} }),
}));
vi.mock("@/app/(app)/actions", () => ({ logout: async () => {} }));
vi.mock("@/components/now-playing", () => ({ NowPlaying: () => createElement("span", { "data-chip": "" }) }));
vi.mock("@/components/now-playing-context", () => ({ useNowPlaying: () => ({ playing: np.playing }) }));
vi.mock("@/components/user-context", () => ({ useUid: () => "ownerownerow" }));

async function header(): Promise<string> {
  const { DenChrome } = await import("@/app/(app)/chrome");
  return renderToStaticMarkup(createElement(DenChrome, { name: "Rem", image: null }));
}

/** The attribution link's opening tag and its inner HTML. */
function attribution(html: string): { open: string; inner: string }[] {
  return [...html.matchAll(/(<a\b[^>]*data-spotify-attribution[^>]*>)([\s\S]*?)<\/a>/g)].map((m) => ({ open: m[1], inner: m[2] }));
}

const attr = (tag: string, name: string) => tag.match(new RegExp(`\\b${name}="([^"]*)"`))?.[1];

beforeEach(() => {
  np.playing = null;
});

describe("71779 C1: Spotify's logo in the app header", () => {
  it("one link labelled Open Spotify, holding the full logo at 70px and the icon at 21px", async () => {
    const links = attribution(await header());
    expect(links).toHaveLength(1);
    const { open, inner } = links[0];
    expect(attr(open, "aria-label")).toBe("Open Spotify");
    expect(attr(open, "target")).toBe("_blank");
    expect(attr(open, "rel")?.split(" ").sort()).toEqual(["noopener", "noreferrer"]);
    const imgs = [...inner.matchAll(/<img\b[^>]*>/g)].map((m) => m[0]);
    const logo = imgs.find((t) => attr(t, "src") === "/spotify-logo-white.svg");
    const icon = imgs.find((t) => attr(t, "src") === "/spotify-icon-white.svg");
    expect(logo, "full logo").toBeDefined();
    expect(icon, "icon").toBeDefined();
    expect(attr(logo!, "alt")).toBe("Spotify");
    expect(Number(attr(logo!, "width"))).toBeGreaterThanOrEqual(70);
    expect(attr(logo!, "style")).toContain("width:70px");
    expect(Number(attr(icon!, "width"))).toBeGreaterThanOrEqual(21);
    expect(attr(icon!, "style")).toContain("width:21px");
    // The full logo from sm up, the icon below it: never both, never neither.
    expect(attr(logo!, "class")).toMatch(/(^| )hidden( |$)/);
    expect(attr(logo!, "class")).toMatch(/(^| )sm:block( |$)/);
    expect(attr(icon!, "class")).toMatch(/(^| )sm:hidden( |$)/);
    // The exclusion zone: half the icon's height, 10px of padding on every side.
    expect(attr(open, "class")).toMatch(/(^| )p-2\.5( |$)/);
  });

  it("links to the playing song on Spotify, and to Spotify when nothing plays", async () => {
    expect(attr(attribution(await header())[0].open, "href")).toBe("https://open.spotify.com");
    np.playing = { track: { id: "4uLU6hMCjMI75M1A2tKUQC", title: "T", artist: "A" }, isPlaying: true };
    expect(attr(attribution(await header())[0].open, "href")).toBe("https://open.spotify.com/track/4uLU6hMCjMI75M1A2tKUQC");
  });

  it("sits beside the now-playing chip, not inside it", async () => {
    const html = await header();
    const chip = html.indexOf('<div class="den-np">');
    const logo = html.indexOf("data-spotify-attribution");
    expect(chip).toBeGreaterThan(-1);
    expect(logo).toBeGreaterThan(-1);
    expect(logo).toBeLessThan(chip);
  });
});
