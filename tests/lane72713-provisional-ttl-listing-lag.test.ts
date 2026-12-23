// Lane 72713 (NOW_PLAYING_2S L2, §3's "Phase 3's late store rows" row): since Phase 3 the open tab
// no longer harvests (history-actions.ts: refreshHistoryAction reads the store only), so a play
// Home minted reaches the store when a tick lists it: end to stored p50 72 s, p95 300 s, max 644 s
// (multi-user PLAN §7.4, Rem's plays Oct 12-14), and reaches the screen at Home's next refresh, up
// to one sync interval (2 min in normal mode) later. A provisional that expires before then drops
// out of today's list and comes back one refresh later. At a 5-minute TTL a play stored at the p95
// was dropped by any refresh between 300 s and its listing.
import { describe, expect, it } from "vitest";
import { DEFAULT_SYNC_INTERVAL_MS } from "@/lib/budget/sync-interval";
import { addPlay, PROVISIONAL_TTL_MS, reconcilePlays, songPlays, type PlayRow, type Provisional } from "@/lib/optimistic-play";

const T0 = Date.parse("2026-12-23T07:00:00.000Z");
const STORED_P95_MS = 300_000; // PLAN §7.4: end to stored, p95
const row = (plays: number, at: number, over: Partial<PlayRow> = {}): PlayRow => ({
  id: "t1",
  name: "Song",
  artist: "Artist",
  uri: "spotify:track:t1",
  album: null,
  albumImage: null,
  durationMs: 200_000,
  plays,
  lastPlayed: new Date(at).toISOString(),
  firstPlayed: new Date(at).toISOString(),
  source: null,
  ...over,
});

/** The mint as den-home.tsx does it: the baseline from the rows on screen, then addPlay. */
function mint(view: PlayRow[], at: number, pending = false) {
  const r = row(1, at, pending ? { pending: true } : {});
  const prov: Provisional = { row: r, at, day: "2026-12-23", basePlays: songPlays(view, r.name, r.artist), runMs: 200_000 };
  return { view: addPlay(view, r), provs: [prov] };
}

describe("72713: a play stored at the p95 listing lag never drops out of today's list", () => {
  const shownBy = T0 + STORED_P95_MS + DEFAULT_SYNC_INTERVAL_MS;

  it("a refresh just before the store's row reaches the screen still shows the play", () => {
    const { provs } = mint([], T0);
    // The store has not listed it yet (stored at the p95, shown at the refresh after it).
    const out = reconcilePlays([], provs, shownBy - 1_000);
    expect(songPlays(out.rows, "Song", "Artist")).toBe(1);
    expect(out.remaining).toEqual(provs);
  });

  it("the refresh that brings the store's row confirms it: one play, the provisional retired", () => {
    const { provs } = mint([], T0);
    const mid = reconcilePlays([], provs, shownBy - 1_000);
    const out = reconcilePlays([row(1, T0 - 1_000)], mid.remaining, shownBy);
    expect(songPlays(out.rows, "Song", "Artist")).toBe(1);
    expect(out.remaining).toEqual([]);
  });

  it("control: a pending play the store never lists is still retracted once the TTL passes", () => {
    const { provs } = mint([], T0, true);
    const out = reconcilePlays([], provs, T0 + PROVISIONAL_TTL_MS + 1);
    expect(songPlays(out.rows, "Song", "Artist")).toBe(0);
    expect(out.remaining).toEqual([]);
  });
});
