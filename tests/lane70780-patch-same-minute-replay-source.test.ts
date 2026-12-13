// Lane 70780, defect: when a song is replayed from another context and ends in the same minute as
// a play the payload already holds, patchHistoryPayload lands the right COUNT (8026-3) but pushes
// the OLDER delta row (the one the payload already holds) and skips the new one, so the patched
// payload carries the older play's source twice. history-days.ts:46 says a day row's From is "the
// song's most recent play OVERALL", and FEATURES.md says each play expands to "where it was played
// from". Pure functions; no store, no fetch.
import { describe, expect, it } from "vitest";
import { buildDays } from "@/lib/history-days";
import { patchHistoryPayload, type NewPlayRow } from "@/lib/history-patch";

const MIN = (isoZ: string) => Math.floor(Date.parse(isoZ) / 60000);
const row = (lastPlayed: string, source: string): NewPlayRow =>
  ({ name: "Song", artist: "Artist", album: null, albumImage: null, durationMs: 90_000, lastPlayed, source });

describe("70780: a same-minute replay from another context keeps its own source in the patch", () => {
  // The payload was built after the 12:00:10 play (from Album X) and before the 12:00:50 replay
  // (from Playlist Y); the refresh re-delivers the boundary minute, newest first.
  const hist = {
    images: [], albums: [], sources: ["Album X"],
    tracks: [["Song", "Artist", -1, -1, 90_000]] as [string, string, number, number, number][],
    plays: [[0, MIN("2026-12-03T12:00:10Z"), 0]] as [number, number, number][],
  };
  const out = patchHistoryPayload(hist, [row("2026-12-03T12:00:50Z", "Playlist Y"), row("2026-12-03T12:00:10Z", "Album X")]);
  const days = buildDays(out, 0);

  it("control: the count is two (8026-3)", () => {
    expect(days.rows.get("2026-12-03")?.[0].plays).toBe(2);
  });
  it("the day row's From is the replay's context, the song's most recent play", () => {
    expect(days.rows.get("2026-12-03")?.[0].source).toBe("Playlist Y");
  });
  it("the per-play rows carry each play's own context", () => {
    expect(days.playRows.get("2026-12-03")?.map((r) => r.source)).toEqual(["Playlist Y", "Album X"]);
  });
  it("control: the same two plays from an empty payload carry both sources", () => {
    const fromEmpty = patchHistoryPayload(
      { images: [], albums: [], sources: [], tracks: [], plays: [] },
      [row("2026-12-03T12:00:50Z", "Playlist Y"), row("2026-12-03T12:00:10Z", "Album X")],
    );
    expect(buildDays(fromEmpty, 0).playRows.get("2026-12-03")?.map((r) => r.source)).toEqual(["Playlist Y", "Album X"]);
  });
});
