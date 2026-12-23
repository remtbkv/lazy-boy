// Lane 8571, finding 7416-1 (from lane 7416's audit of album-thumb), cases ported from that audit's test.
//
// AlbumThumb (src/components/album-thumb.tsx) promises a themed music-note fallback, but only a missing
// src got it: the <img> had no onError, so an art URL that failed to load (a 404, a dropped connection)
// kept the bare muted box or the browser's broken image. The component now holds the failed src in state
// from the img's onError and shows the note for it; a new src is not the failed one, so it shows the image.
//
// The repo has no DOM test environment, so the component is called as a function with React's hooks
// stubbed (as lanes 7416, 7942 and 8335 did): useState keeps its slot across calls, so the state the
// onError sets is what the next render reads. Real: album-thumb.tsx. Stubbed: the browser's image load,
// simulated by calling the img's onError (a load that succeeds never calls it).
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const hooks = vi.hoisted(() => ({ slots: [] as unknown[], i: 0 }));
vi.mock("react", async (orig) => {
  const real = await orig<typeof import("react")>();
  return {
    ...real,
    useState: (init: unknown) => {
      const k = hooks.i++;
      if (!(k in hooks.slots)) hooks.slots[k] = typeof init === "function" ? (init as () => unknown)() : init;
      const set = (v: unknown) => {
        hooks.slots[k] = typeof v === "function" ? (v as (p: unknown) => unknown)(hooks.slots[k]) : v;
      };
      return [hooks.slots[k], set];
    },
    useRef: (init: unknown) => {
      const k = hooks.i++;
      if (!(k in hooks.slots)) hooks.slots[k] = { current: init };
      return hooks.slots[k];
    },
    useEffect: () => {},
  };
});

import { AlbumThumb } from "@/components/album-thumb";

type El = { type: unknown; props: Record<string, unknown> & { children?: unknown } };
function find(node: unknown, type: string): El | null {
  if (!node || typeof node !== "object") return null;
  if (Array.isArray(node)) {
    for (const c of node) {
      const f = find(c, type);
      if (f) return f;
    }
    return null;
  }
  const el = node as El;
  if (el.type === type) return el;
  return find(el.props?.children, type);
}
// One render of the same mounted thumb: the hook slots persist across calls until beforeEach clears them.
const render = (src: string | null | undefined) => {
  hooks.i = 0;
  return AlbumThumb({ src }) as unknown;
};
const fail = (node: unknown) => {
  const onError = find(node, "img")?.props.onError;
  expect(typeof onError, "the <img> has an onError handler").toBe("function");
  (onError as (e: unknown) => void)({ currentTarget: {} });
};

const GONE = "https://i.scdn.co/image/gone";
const FRESH = "https://i.scdn.co/image/fresh";

beforeEach(() => {
  hooks.slots = [];
  hooks.i = 0;
});

describe("AlbumThumb fallback (finding 7416-1)", () => {
  it("control: a missing src (null, undefined, empty) shows the note, no img", () => {
    for (const src of [null, undefined, ""]) {
      const html = renderToStaticMarkup(createElement(AlbumThumb, { src }));
      expect(html).toContain("<svg");
      expect(html).not.toContain("<img");
    }
  });

  it("control: a src that loads keeps showing the image", () => {
    const first = render(FRESH);
    expect(find(first, "img")?.props.src).toBe(FRESH);
    expect(find(first, "svg")).toBeNull();
    const again = render(FRESH);
    expect(find(again, "img")?.props.src).toBe(FRESH);
    expect(find(again, "svg")).toBeNull();
  });

  it("a src that fails to load shows the note", () => {
    fail(render(GONE));
    const after = render(GONE);
    expect(find(after, "img"), "no <img> after the failure").toBeNull();
    expect(find(after, "svg"), "the note shows").not.toBeNull();
  });

  it("a new src after a failed one shows the new image", () => {
    fail(render(GONE));
    expect(find(render(GONE), "img")).toBeNull();
    const next = render(FRESH);
    expect(find(next, "img")?.props.src, "the new src shows as an image").toBe(FRESH);
    expect(find(next, "svg")).toBeNull();
  });
});
