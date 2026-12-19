// Lane 70202, mutant P12: the provisional's song identity is artist + name
// (optimistic-play.ts:51-52). Two songs with one title by different artists ("Intro") are two
// songs: a just-finished play of one must not land on the other's row, and the other's play
// must not confirm it. Pure; no React, no network.
import { describe, expect, it } from "vitest";
import { addPlay, reconcilePlays, songPlays, type PlayRow, type Provisional } from "@/lib/optimistic-play";

const row = (artist: string, plays: number, lastPlayed: string): PlayRow => ({
  id: `${artist}-intro`,
  name: "Intro",
  artist,
  uri: `spotify:track:${artist}`,
  album: null,
  albumImage: null,
  durationMs: 90_000,
  plays,
  lastPlayed,
  firstPlayed: lastPlayed,
  source: null,
});

const NOW = Date.parse("2026-10-14T18:00:00Z");

describe("a provisional play keeps to its own artist's song", () => {
  it("addPlay gives a same-title song by another artist its own row", () => {
    const out = addPlay([row("The xx", 2, "2026-10-14T17:00:00Z")], row("M83", 1, "2026-10-14T17:59:00Z"));
    expect(out.map((r) => [r.artist, r.plays])).toEqual([
      ["M83", 1],
      ["The xx", 2],
    ]);
  });

  it("songPlays counts only that artist's rows", () => {
    expect(songPlays([row("The xx", 2, "2026-10-14T17:00:00Z")], "Intro", "M83")).toBe(0);
  });

  it("the other artist's new play does not confirm the provisional", () => {
    const prov: Provisional = { row: row("M83", 1, "2026-10-14T17:59:00Z"), at: NOW - 10_000, day: "2026-10-14", basePlays: 0, runMs: 0 };
    const server = [row("The xx", 3, "2026-10-14T17:58:00Z")];
    const { rows, remaining } = reconcilePlays(server, [prov], NOW);
    expect(remaining).toHaveLength(1);
    expect(rows.find((r) => r.artist === "M83")?.plays).toBe(1);
  });
});
