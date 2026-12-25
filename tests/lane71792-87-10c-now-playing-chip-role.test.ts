// Lane 71792, finding 71787-10, the now-playing chip (pending Rem): the chip was a focusable button
// labelled "Now playing: …" whose Enter did nothing on a device that can hover, and on touch, where
// a tap toggles playback, it said nothing about the state. Now it is a plain group (no button) where
// the device can hover, and a toggle button with aria-pressed on touch.
//
// No DOM: NowPlaying is called as a function with React's hooks stubbed (the approach of main's
// tests/lane70405-harness.ts); the provider is stubbed with a playing song.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { copy } from "./copy-text";

const H = vi.hoisted(() => ({ canHover: true, toggled: 0 }));
vi.mock("react", async (orig) => {
  const real = await orig<typeof import("react")>();
  return {
    ...real,
    useState: (init: unknown) => [typeof init === "function" ? (init as () => unknown)() : init, () => {}],
    useRef: (init: unknown) => ({ current: init }),
    useEffect: () => {},
    useSyncExternalStore: () => H.canHover,
  };
});
const NP = vi.hoisted(() => ({ isPlaying: true }));
vi.mock("@/components/now-playing-context", () => ({
  useNowPlaying: () => ({
    playing: { track: { id: "t1", title: "Song", artist: "Artist", albumImage: null }, isPlaying: NP.isPlaying, progressMs: 0, durationMs: 1000 },
    toggle: async () => {
      H.toggled++;
      return { ok: true };
    },
  }),
}));
vi.mock("@/lib/toast", () => ({ toast: { error: () => {} } }));

const { NowPlaying } = await import("@/components/now-playing");

type El = { type: unknown; props: Record<string, unknown> };
/** The chip's outer element as React would render it: Chip expanded to its host element. */
function chip(): El {
  const tree = (NowPlaying as () => El)();
  const outer = (tree.props.children as El[]).find((c) => c && typeof c === "object" && "props" in c && c.props["aria-label"])!;
  return typeof outer.type === "function" ? (outer.type as (p: unknown) => El)(outer.props) : outer;
}

beforeEach(() => {
  H.toggled = 0;
  NP.isPlaying = true;
});
afterEach(() => vi.unstubAllGlobals());

describe("71787-10: the now-playing chip", () => {
  // Land 71758: with 71794's C2 the chip there is the song's link back to Spotify, whose Enter opens it.
  it("where the device can hover: a link to the song, not a button, with no click", () => {
    H.canHover = true;
    const el = chip();
    expect([el.type, el.props.href, el.props["aria-label"], el.props.onClick, el.props["aria-pressed"]]).toEqual([
      "a",
      expect.stringMatching(/^https:\/\/open\.spotify\.com\/track\//),
      copy("SH7", { title: "Song", artist: "Artist" }),
      undefined,
      undefined,
    ]);
  });

  it("on touch: a toggle button that says whether it is playing, and a tap toggles", () => {
    H.canHover = false;
    let el = chip();
    expect([el.type, el.props["aria-pressed"]]).toEqual(["button", true]);
    (el.props.onClick as () => void)();
    expect(H.toggled).toBe(1);
    NP.isPlaying = false;
    el = chip();
    expect(el.props["aria-pressed"]).toBe(false);
  });
});
