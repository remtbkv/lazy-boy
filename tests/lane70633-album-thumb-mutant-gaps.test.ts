// Lane 70633, hand-mutant pass over src/components/album-thumb.tsx. The failed-image fallback is pinned
// (lanes 8571, 8585); the img's attributes are not. Each case below is green at main and red on a
// one-line mutant that passed every related test: A2 a non-empty alt (a screen reader reads "Album art"
// before every track-list row, beside the title the row already has; finding 70529-10 (lane 70610)
// gave PlaylistThumb the same alt="", the convention for art beside its own text), A7 eager loading (a
// long playlist fetches every cover up front, against docs/CONVENTIONS.md "lazy-load the rest so
// mobile/cellular doesn't fetch everything up front"), A8 the note's svg exposed to assistive tech.
//
// Rendered with react-dom/server, as the control rows of tests/lane8571-album-thumb-failed-image.test.ts.
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { AlbumThumb } from "@/components/album-thumb";

const SRC = "https://i.scdn.co/image/ab67616d00004851cafe";

describe("AlbumThumb's attributes (lane 70633)", () => {
  it("the art is decorative (alt=\"\") and lazy-loaded", () => {
    const html = renderToStaticMarkup(createElement(AlbumThumb, { src: SRC }));
    expect(html).toMatch(/<img [^>]*alt=""/);
    expect(html).toMatch(/<img [^>]*loading="lazy"/);
  });

  it("the music-note fallback is hidden from assistive tech", () => {
    const html = renderToStaticMarkup(createElement(AlbumThumb, { src: null }));
    expect(html).toMatch(/<svg [^>]*aria-hidden="true"/);
  });
});
