// Lane 8585, finding 8581-2, cases ported from lane 8581's red test (its review of lane 8571, finding
// 7416-1). AlbumThumb's fallback rode the img's onError only
// (src/components/album-thumb.tsx `onError={() => setFailed(src)}`). An art URL that fails before React
// hydrates the server-rendered row fires its error event before the handler exists, and React 19.2.4
// does not replay it (react-dom-client.development.js: prepareToHydrateHostInstance only attaches the
// load/error listeners; commitHydratedInstance is empty), so the row keeps the bare muted box. Lane
// 8577 closed the same gap in PlaylistThumb with a mount check of `complete && naturalWidth === 0`;
// lane 8571 named it under "For Rem" and left it. Red at main 7e85d40. The component now puts a ref on
// the img and, in a mount effect keyed on src, marks a complete image with naturalWidth 0 as failed.
//
// The browser's state is emulated: a server-rendered <img> whose load already failed is `complete` with
// `naturalWidth` 0 (HTML: `complete` is true for a broken image). Whatever ref the component puts on its
// <img> is pointed at such an element, effects run as after a commit, and the next render must show the
// note. Hooks are emulated as in tests/lane8577-playlist-thumb-failed-image.test.ts.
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
      if (!(k in h.slots)) h.slots[k] = typeof v === "function" ? (v as () => unknown)() : v;
      return [h.slots[k], (n: unknown) => void (h.slots[k] = typeof n === "function" ? (n as (p: unknown) => unknown)(h.slots[k]) : n)];
    },
    useRef: (v: unknown) => {
      const k = h.i++;
      if (!(k in h.slots)) h.slots[k] = { current: v };
      return h.slots[k];
    },
    useEffect: (fn: () => void, deps?: unknown[]) => {
      h.effects.push({ fn, deps });
    },
    useLayoutEffect: (fn: () => void, deps?: unknown[]) => {
      h.effects.push({ fn, deps });
    },
  };
});

const { AlbumThumb } = await import("@/components/album-thumb");

type El = ReactElement<Record<string, unknown>>;
function find(el: unknown, type: string): El | null {
  if (!el || typeof el !== "object") return null;
  if (Array.isArray(el)) {
    for (const c of el) {
      const hit = find(c, type);
      if (hit) return hit;
    }
    return null;
  }
  const e = el as El;
  if (e.type === type) return e;
  return find(e.props?.children, type);
}
function renderOnly(src: string): El {
  h.i = 0;
  h.effects = [];
  return AlbumThumb({ src }) as El;
}
function runEffects() {
  h.effects.forEach((e, k) => {
    const prev = h.prevDeps[k];
    if (!prev || !e.deps || e.deps.some((d, j) => d !== prev[j])) e.fn();
    h.prevDeps[k] = e.deps;
  });
}
/** Hydrate the row over a server-rendered <img> in state `dom`, then render again. */
function hydrateOver(src: string, dom: { complete: boolean; naturalWidth: number }): El {
  h.slots = [];
  h.prevDeps = [];
  const first = renderOnly(src);
  const ref = find(first, "img")?.props.ref as unknown;
  if (typeof ref === "function") ref(dom);
  else if (ref && typeof ref === "object") (ref as { current: unknown }).current = dom;
  runEffects();
  const again = renderOnly(src);
  runEffects();
  return again;
}

const SRC = "https://i.scdn.co/image/ab67616d00004851dead";

describe("8581: album art that failed before hydration shows the note", () => {
  it("a server-rendered <img> already broken at hydration (complete, naturalWidth 0) gives the note", () => {
    const el = hydrateOver(SRC, { complete: true, naturalWidth: 0 });
    expect(find(el, "img"), "the broken image is replaced by the music-note fallback").toBeNull();
    expect(find(el, "svg")).not.toBeNull();
  });

  it("control: art that loaded before hydration (complete, naturalWidth 640) keeps the image", () => {
    const el = hydrateOver(SRC, { complete: true, naturalWidth: 640 });
    expect(find(el, "img")?.props.src).toBe(SRC);
  });

  it("control: art still loading at hydration (not complete) keeps the image", () => {
    const el = hydrateOver(SRC, { complete: false, naturalWidth: 0 });
    expect(find(el, "img")?.props.src).toBe(SRC);
  });
});
