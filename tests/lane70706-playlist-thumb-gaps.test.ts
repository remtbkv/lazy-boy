// Lane 70706 (hand-mutant pass over playlist-thumb.tsx since 70403). The fallback's `!src` half
// (`if (!src || failed === src) {`) held by no test at 1a22ed05: with it dropped (T3, `if (failed
// === src) {`), a thumb whose cover failed and whose playlist then lost its cover (src null, the
// library sync storing no image) renders an <img> with no src over a pulsing skeleton forever, in
// place of the music-note square the comment promises for a missing image ("with a themed fallback").
//
// Hooks emulated and the <img> stubbed as in tests/lane8584-playlist-thumb-new-src-after-failure.test.ts.
// Real: playlist-thumb.tsx.
import type { ReactElement } from "react";
import { describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  slots: [] as unknown[],
  i: 0,
  effects: [] as { fn: () => void; deps?: unknown[] }[],
  prevDeps: [] as (unknown[] | undefined)[],
}));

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
    useEffect: (fn: () => void, deps?: unknown[]) => {
      h.effects.push({ fn, deps });
    },
  };
});

const { PlaylistThumb } = await import("@/components/playlist-thumb");

type El = ReactElement<Record<string, unknown>>;
function render(props: { src: string | null; name: string }): El {
  h.i = 0;
  h.effects = [];
  const out = PlaylistThumb(props) as El;
  h.effects.forEach((e, k) => {
    const prev = h.prevDeps[k];
    if (!prev || !e.deps || e.deps.some((d, j) => d !== prev[j])) e.fn();
    h.prevDeps[k] = e.deps;
  });
  return out;
}
function find(el: unknown, type: string): El | null {
  if (!el || typeof el !== "object") return null;
  const e = el as El;
  if (e.type === type) return e;
  const kids = (e.props?.children ?? []) as unknown;
  for (const c of Array.isArray(kids) ? kids : [kids]) {
    const hit = find(c, type);
    if (hit) return hit;
  }
  return null;
}
function pointRefs(img: unknown) {
  for (const s of h.slots) if (s && typeof s === "object" && "current" in (s as object)) (s as { current: unknown }).current = img;
}

const DEAD = "https://mosaic.scdn.co/640/dead";

describe("70706: a thumb whose cover failed and then went away shows the fallback", () => {
  it("the cover fails, then the same mounted thumb gets src null: the music-note square, no <img> (T3)", () => {
    h.slots = [];
    h.prevDeps = [];
    const el = render({ src: DEAD, name: "Mix" });
    pointRefs({ complete: false, naturalWidth: 0 });
    (find(el, "img")!.props.onError as () => void)();
    pointRefs(null);
    expect(find(render({ src: DEAD, name: "Mix" }), "img"), "the dead URL shows the fallback").toBeNull();
    const after = render({ src: null, name: "Mix" });
    console.log(`[70706 T3] img=${!!find(after, "img")} svg=${!!find(after, "svg")}`);
    expect(find(after, "img")).toBeNull();
    expect(find(after, "svg")).not.toBeNull();
  });

  // T4: `aria-hidden` dropped from the fallback's <svg>. The square sits inside the Playlists tile
  // link beside the playlist's name as text (playlists-grid.tsx), so the note is decorative like the
  // cover (alt="", 70529-10); unhidden, a screen reader can announce an unnamed graphic in each
  // coverless tile. No test read the attribute at 1a22ed05.
  it("the fallback's music note is hidden from assistive tech (T4)", () => {
    h.slots = [];
    h.prevDeps = [];
    const svg = find(render({ src: null, name: "Mix" }), "svg");
    console.log(`[70706 T4] aria-hidden=${svg?.props["aria-hidden"]}`);
    expect(svg?.props["aria-hidden"]).toBe(true);
  });
});
