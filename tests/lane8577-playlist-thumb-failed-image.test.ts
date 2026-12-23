// Lane 8577, finding 7919-3 (from lane 7919's audit of the Home components), cases copied from
// that audit's test.
//
// PlaylistThumb drew its themed fallback (the music-note square) only when `src` was null. The
// <img> had an onLoad and no onError, so a cover URL that failed (a 404 from Spotify's CDN, a
// dropped connection) left `loaded` false: the image stayed at opacity-0 over a skeleton that
// pulsed for as long as the page was open. If the failure landed before hydration, the mount
// effect's `ref.current?.complete` check was true for a BROKEN image too (HTML: `complete` is
// true when the current request is "broken"), so `loaded` turned true and the browser's
// broken-image box showed at full opacity. A failed cover now shows the fallback: onError sets a
// failed state, and so does the mount effect when the image is complete with naturalWidth 0.
//
// The repo has no DOM test environment, so the component is called as a function with React's
// hooks stubbed by a small emulator (state, refs and effects keep their slots across renders, as
// lanes 7919, 7942 and 8335 did). Real: playlist-thumb.tsx. Stubbed: the <img> element the ref
// points at.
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
/** The ref slot is the second hook (useState, then useRef). */
const refSlot = () => h.slots[1] as { current: unknown };
/** What the user sees: the fallback square, or the image box (pulsing or not, image shown or not). */
function looks(el: El) {
  const img = find(el, "img");
  if (!img) return find(el, "svg") ? "fallback" : "nothing";
  const pulsing = String(el.props.className).includes("animate-pulse");
  const visible = String(img.props.className).includes("opacity-100");
  return `${pulsing ? "pulsing" : "steady"} skeleton, image ${visible ? "shown" : "hidden"}`;
}

const SRC = "https://i.scdn.co/image/ab67616d0000b273deadbeef";

describe("7919-3: a cover that fails to load shows the fallback", () => {
  it("fails after mount (the img's error event): the fallback replaces the pulsing skeleton", () => {
    reset();
    let el = render({ src: SRC, name: "Mix" });
    refSlot().current = { complete: false, naturalWidth: 0 };
    const img = find(el, "img")!;
    // The browser fires `error` on the <img>; whatever the component wired for it runs.
    (img.props.onError as (() => void) | undefined)?.();
    el = render({ src: SRC, name: "Mix" });
    expect(looks(el)).toBe("fallback");
  });

  it("failed before hydration (complete, naturalWidth 0): the fallback, not a broken image at full opacity", () => {
    reset();
    h.slots[1] = { current: { complete: true, naturalWidth: 0 } };
    render({ src: SRC, name: "Mix" });
    const el = render({ src: SRC, name: "Mix" });
    expect(looks(el)).toBe("fallback");
  });

  it("control: a cover that loads after mount (onLoad) shows the image", () => {
    reset();
    let el = render({ src: SRC, name: "Mix" });
    expect(looks(el)).toBe("pulsing skeleton, image hidden");
    (find(el, "img")!.props.onLoad as () => void)();
    el = render({ src: SRC, name: "Mix" });
    expect(looks(el)).toBe("steady skeleton, image shown");
  });

  it("control: a cached cover (complete, naturalWidth 640) shows at once", () => {
    reset();
    h.slots[1] = { current: { complete: true, naturalWidth: 640 } };
    render({ src: SRC, name: "Mix" });
    const el = render({ src: SRC, name: "Mix" });
    expect(looks(el)).toBe("steady skeleton, image shown");
  });

  it("control: no src renders the fallback", () => {
    reset();
    expect(looks(render({ src: null, name: "Mix" }))).toBe("fallback");
  });
});
