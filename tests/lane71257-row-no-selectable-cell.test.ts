// Lane 71257 (hand mutants since 44b7ec53). 3cb14098's promise, COMMON.md:237-238 "A long-press on
// any phone row never selects text", is held by tests/lane71029-row-select-none-phone-70992-3.test.ts
// for the title, artist and album cells by name only, and only for a row that is not playing. Mutant
// L1 (the duration cell, track-list.tsx:254, given `select-text`) passes it. This case reads every
// class on the whole row, for a plain row and for the current row: no token may opt the phone back
// into selection (bare select-text/select-all/select-auto; the sm: forms are desktop only).
// Landed by lane 71303 for finding 71257-4 (the duration cell's L1 gap against COMMON.md:237-238).
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { copy, html as escaped } from "./copy-text";

const h = vi.hoisted(() => ({ playing: null as null | { track: { id: string }; isPlaying: boolean } }));

vi.mock("@/lib/toast", () => ({ toast: { success: () => {}, error: () => {} } }));
vi.mock("@/components/user-context", () => ({ useUid: () => "u71257" }));
vi.mock("@/components/now-playing-context", () => ({
  useNowPlaying: () => ({ playing: h.playing, playOptimistic: () => {}, refresh: () => {}, toggle: async () => ({ ok: true }) }),
}));
vi.mock("@/app/(app)/actions", () => {
  const ok = async () => ({ ok: true });
  return {
    addToQueueAction: ok,
    playFromPlaylistAction: ok,
    playTrackAction: ok,
    removeFromPlaylistAction: ok,
    saveToLikedAction: ok,
    playPlaylistTrackAction: ok,
    trackMenuAction: ok,
  };
});

const { TrackList } = await import("@/components/track-list");

const TRACK = {
  id: "t71257",
  uri: "spotify:track:t71257",
  title: "Row Title",
  artist: "Row Artist",
  album: "Row Album",
  albumImage: null,
  durationMs: 200000,
  addedAt: "2026-12-01T00:00:00Z",
};

function rowMarkup(): string {
  const html = renderToStaticMarkup(
    createElement(TrackList, { tracks: [TRACK] as never, duplicatePositions: [0] }),
  );
  const m = html.match(/<li[^>]*id="t-t71257"[\s\S]*?<\/li>/);
  if (!m) throw new Error("no row for t71257");
  return m[0];
}

function phoneSelectable(li: string): string[] {
  const bad: string[] = [];
  for (const m of li.matchAll(/class="([^"]*)"/g)) {
    for (const c of m[1].split(/\s+/)) if (/^select-(text|all|auto)$/.test(c)) bad.push(m[1]);
  }
  return bad;
}

describe("71257: no cell of a playlist row is selectable on the phone", () => {
  it("a plain row", () => {
    h.playing = null;
    const li = rowMarkup();
    expect(li).toContain("3:20");
    expect(phoneSelectable(li)).toEqual([]);
  });

  it("the current row (play/pause in the number cell)", () => {
    h.playing = { track: { id: "t71257" }, isPlaying: true };
    try {
      const li = rowMarkup();
      expect(li).toContain(`aria-label="${escaped(copy("PD15"))}"`);
      expect(phoneSelectable(li)).toEqual([]);
    } finally {
      h.playing = null;
    }
  });
});
