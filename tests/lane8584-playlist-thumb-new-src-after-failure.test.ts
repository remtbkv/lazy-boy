// Lane 8584, finding 8581-1 (from lane 8581's review of lane 8577), the red case ported from that
// review's test.
//
// PlaylistThumb's `failed` was a boolean that nothing cleared: after a cover URL failed, a new src
// for the same mounted thumb still rendered the music-note fallback (`if (!src || failed) {`). The
// playlists grid keys rows by playlist id, so a refresh that brought the playlist's new cover URL
// (a dead mosaic URL is usually one Spotify has replaced) kept the note until a remount. The thumb
// now holds the failed src, as AlbumThumb does, so only that src shows the fallback.
//
// The repo has no DOM test environment, so the component is called as a function with React's
// hooks stubbed by the emulator lane 8577's test uses (state, refs and effects keep their slots
// across renders). Real: playlist-thumb.tsx. Stubbed: the <img> element the ref points at.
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
/** One render, then the effects whose deps changed, as React would run them after commit. */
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
function reset() {
  h.slots = [];
  h.prevDeps = [];
}
/** Point every ref-like slot at `img` (the fallback branch renders no <img>, so null there). */
function pointRefs(img: unknown) {
  for (const s of h.slots) if (s && typeof s === "object" && "current" in (s as object)) (s as { current: unknown }).current = img;
}
/** Mount on `src`, let the <img> fire error, re-render: the thumb now shows the fallback. */
function failOn(src: string): El {
  reset();
  const el = render({ src, name: "Mix" });
  pointRefs({ complete: false, naturalWidth: 0 });
  (find(el, "img")!.props.onError as () => void)();
  pointRefs(null);
  return render({ src, name: "Mix" });
}

const DEAD = "https://mosaic.scdn.co/640/dead";
const NEW = "https://mosaic.scdn.co/640/new";

describe("8581-1: a failed cover does not stick to the playlist's next cover URL", () => {
  it("the cover fails, then the same mounted thumb gets a new src: the new image renders", () => {
    expect(find(failOn(DEAD), "img"), "the dead URL shows the fallback (7919-3)").toBeNull();
    // The refresh brings the playlist's new cover URL to the same mounted thumb.
    const img = find(render({ src: NEW, name: "Mix" }), "img");
    expect(img, "a new src after a failed one renders an <img>, not the fallback").not.toBeNull();
    expect(img!.props.src).toBe(NEW);
  });

  it("failed before hydration (the mount check), then a new src: the new image renders", () => {
    reset();
    h.slots[1] = { current: { complete: true, naturalWidth: 0 } };
    render({ src: DEAD, name: "Mix" });
    pointRefs(null);
    expect(find(render({ src: DEAD, name: "Mix" }), "img"), "the broken image shows the fallback").toBeNull();
    const img = find(render({ src: NEW, name: "Mix" }), "img");
    expect(img, "a new src after a failed one renders an <img>").not.toBeNull();
    expect(img!.props.src).toBe(NEW);
  });

  it("control: the failed src itself keeps the fallback on later renders", () => {
    failOn(DEAD);
    const el = render({ src: DEAD, name: "Mix" });
    expect(find(el, "img"), "the dead URL still shows the fallback").toBeNull();
    expect(find(el, "svg"), "the fallback is the music-note square").not.toBeNull();
  });
});
