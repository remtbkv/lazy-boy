// Lane 70403 (hand mutants over playlist-thumb.tsx). Lanes 8577 and 8584 hold the fallback after a
// failed image and on a new src; nothing held `priority`, which the file's header says "eager-loads
// + high-prioritizes the covers in the first view (the rest stay lazy)". The grid passes
// `priority={i < 8}` and the playlist page `priority`, so swapping the two branches makes every
// cover past the eighth load at once and the eight in view wait their lazy turn.
//
// Hooks emulated as in tests/lane8577-playlist-thumb-failed-image.test.ts. Real: playlist-thumb.tsx.
import type { ReactElement } from "react";
import { describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ slots: [] as unknown[], i: 0 }));

vi.mock("react", async (orig) => {
  const real = await orig<typeof import("react")>();
  return {
    ...real,
    useState: (v: unknown) => {
      const k = h.i++;
      if (!(k in h.slots)) h.slots[k] = v;
      return [h.slots[k], (n: unknown) => void (h.slots[k] = n)];
    },
    useRef: (v: unknown) => {
      const k = h.i++;
      if (!(k in h.slots)) h.slots[k] = { current: v };
      return h.slots[k];
    },
    useEffect: () => {},
  };
});

const { PlaylistThumb } = await import("@/components/playlist-thumb");

type El = ReactElement<Record<string, unknown>>;
function imgOf(props: { src: string; name: string; priority?: boolean }): El {
  h.slots = [];
  h.i = 0;
  const out = PlaylistThumb(props) as El;
  return out.props.children as El;
}

const SRC = "https://i.scdn.co/image/ab67616d0000b273cafe";

describe("70403: PlaylistThumb's priority covers load first", () => {
  it("priority: eager and high fetch priority", () => {
    const img = imgOf({ src: SRC, name: "Mix", priority: true });
    expect(img.type).toBe("img");
    expect(img.props.loading).toBe("eager");
    expect(img.props.fetchPriority).toBe("high");
  });

  it("no priority (the default): lazy, auto", () => {
    const img = imgOf({ src: SRC, name: "Mix" });
    expect(img.props.loading).toBe("lazy");
    expect(img.props.fetchPriority).toBe("auto");
  });
});
