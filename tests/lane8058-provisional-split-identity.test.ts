// 8040-2: a day's rows are grouped per track id (db.ts:1804 `GROUP BY t.id`), so one song
// (same name and artist) can be two rows: a single and its album version. Before f2fa5761 the
// provisional's baseline (den-home.tsx:968-971 at f2fa5761^ `tracks.find(... identityKey)?.plays`)
// and its confirmation (optimistic-play.ts:91-92 at f2fa5761^ `serverRows.find(...)`,
// `(server?.plays ?? 0) > p.basePlays`) both read only the FIRST row with the identity, so a play
// recorded under the second row never confirmed and was added again on top of the server's count
// until the 5-minute TTL.
import { describe, expect, it } from "vitest";
import { reconcilePlays, songPlays, type PlayRow, type Provisional } from "@/lib/optimistic-play";

const row = (id: string, plays: number, over: Partial<PlayRow> = {}): PlayRow => ({
  id,
  name: "Song",
  artist: "Artist",
  uri: `spotify:track:${id}`,
  album: null,
  albumImage: null,
  durationMs: 200_000,
  plays,
  lastPlayed: "2026-12-03T15:00:00.000Z",
  firstPlayed: "2026-12-03T10:00:00.000Z",
  source: null,
  ...over,
});

const NOW = Date.parse("2026-12-03T15:05:00.000Z");

describe("8040-2: provisional confirmation with one song on two track-id rows", () => {
  it("control: one row per song, the count going up confirms", () => {
    const prov: Provisional = { row: row("single", 1), at: NOW - 60_000, day: "2026-12-03", basePlays: 3, runMs: 0 };
    const server = [row("single", 4)];
    const out = reconcilePlays(server, [prov], NOW);
    expect(out.remaining).toEqual([]);
    expect(out.rows).toEqual(server);
  });

  it("the play lands on the second row (album version 1 -> 2): confirmed, server rows unchanged", () => {
    // At mint the view held single x3 (first) and album x1; the bar played the album version,
    // so basePlays = 3 (the first identity match) and the provisional row carries id "album".
    const prov: Provisional = {
      row: row("album", 1, { lastPlayed: "2026-12-03T15:04:00.000Z" }),
      at: NOW - 60_000,
      day: "2026-12-03",
      basePlays: 3,
      runMs: 0,
    };
    const server = [row("single", 3), row("album", 2, { lastPlayed: "2026-12-03T15:04:00.000Z" })];
    const out = reconcilePlays(server, [prov], NOW);
    // Expected by hand: the store recorded the play (the song's day count went 4 -> 5), so the
    // provisional is confirmed and nothing is added on top.
    expect(out.remaining).toEqual([]);
    expect(out.rows.map((r) => [r.id, r.plays])).toEqual([
      ["single", 3],
      ["album", 2],
    ]);
  });

  // Lane 8058/8076: den-home mints basePlays with songPlays, the song's count over all its
  // rows, so the baseline and the confirmation count the same rows.
  it("songPlays sums every row of the song, case-folded, and no other song's", () => {
    const view = [row("single", 3), row("other", 7, { name: "Other" }), row("album", 1, { name: "SONG" })];
    expect(songPlays(view, "song", "artist")).toBe(4);
    expect(songPlays(view, "Nope", "Artist")).toBe(0);
  });

  it("baseline from songPlays at mint, store not yet caught up: stays provisional", () => {
    // View at mint: single x3, album x1, so basePlays = 4. The sync lands before the store has
    // the play: the rows are unchanged, 4 is not more than 4, so the play is re-added.
    const view = [row("single", 3), row("album", 1)];
    const prov: Provisional = { row: row("album", 1), at: NOW - 60_000, day: "2026-12-03", basePlays: songPlays(view, "Song", "Artist"), runMs: 0 };
    const out = reconcilePlays(view, [prov], NOW);
    expect(out.remaining).toEqual([prov]);
    // Then the store records it on the album row (1 -> 2): confirmed.
    const after = reconcilePlays([row("single", 3), row("album", 2)], [prov], NOW);
    expect(after.remaining).toEqual([]);
  });
});
