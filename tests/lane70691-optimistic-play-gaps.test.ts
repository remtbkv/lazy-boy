// Lane 70691 (hand mutants over src/lib/optimistic-play.ts at 72f19df1): each case holds one
// line of the merge rules that a one-line mutant changed with the whole suite green. Expectations
// come from the file's own comments: the identity is the song's (artist, name), and addPlay
// gives "an existing row for the song" the play and the new timestamp, keeping the rest of it.
import { describe, expect, it } from "vitest";
import { addPlay, reconcilePlays, songPlays, type PlayRow, type Provisional } from "@/lib/optimistic-play";

const row = (over: Partial<PlayRow> = {}): PlayRow => ({
  id: "id",
  name: "Song",
  artist: "Artist",
  uri: "spotify:track:1",
  album: "Album",
  albumImage: null,
  durationMs: 200_000,
  plays: 1,
  lastPlayed: "2026-12-12T12:00:00.000Z",
  firstPlayed: "2026-12-12T12:00:00.000Z",
  source: null,
  ...over,
});
const NOW = Date.parse("2026-12-12T12:05:00.000Z");
const prov = (over: Partial<PlayRow>, basePlays: number): Provisional => ({
  row: row({ lastPlayed: "2026-12-12T12:05:00.000Z", ...over }),
  at: NOW,
  day: "2026-12-12",
  basePlays,
  runMs: 0,
});

describe("70691 A8: the identity keeps artist and name apart", () => {
  // Artist "Ab" / title "C" and artist "A" / title "BC" are two songs; joined without the
  // separator both read "abc".
  it("songPlays does not count the other song", () => {
    const rows = [row({ artist: "Ab", name: "C", plays: 2 }), row({ artist: "A", name: "BC", plays: 5 })];
    expect(songPlays(rows, "C", "Ab")).toBe(2);
  });
  it("addPlay gives the other song its own row", () => {
    const out = addPlay([row({ id: "x", artist: "A", name: "BC", plays: 5 })], row({ id: "y", artist: "Ab", name: "C" }));
    expect(out).toHaveLength(2);
    expect(out.find((r) => r.id === "x")?.plays).toBe(5);
  });
  it("the other song's new play does not confirm the provisional", () => {
    const p = prov({ artist: "Ab", name: "C" }, 0);
    const out = reconcilePlays([row({ artist: "A", name: "BC", plays: 1 })], [p], NOW + 4_000);
    expect(out.remaining).toEqual([p]);
  });
});

describe("70691 A13: a play with no context keeps the row's From", () => {
  it("addPlay with a null source keeps the existing row's source", () => {
    const out = addPlay([row({ source: "Mix" })], row({ source: null, lastPlayed: "2026-12-12T12:05:00.000Z" }));
    expect(out[0].plays).toBe(2);
    expect(out[0].source).toBe("Mix");
  });
});
