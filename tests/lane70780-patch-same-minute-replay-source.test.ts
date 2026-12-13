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

// Lane 70824, finding 70823-1: the rank rule above assumes the payload holds the OLDER plays of the
// minute. A sync can add the older play after the payload holds the newer one, and the newest-rows
// rule then landed the newer play twice. Held plays are matched by source first.
describe("70823-1: the payload holds the NEWER play of the minute and the delta re-delivers both", () => {
  const hist = {
    images: [], albums: [], sources: ["Playlist Y"],
    tracks: [["Song", "Artist", -1, -1, 90_000]] as [string, string, number, number, number][],
    plays: [[0, MIN("2026-12-03T12:00:50Z"), 0]] as [number, number, number][],
  };
  const delta = [row("2026-12-03T12:00:50Z", "Playlist Y"), row("2026-12-03T12:00:10Z", "Album X")];
  const out = patchHistoryPayload(hist, delta);

  it("H4: the older play lands with its own source, after the newer one", () => {
    const days = buildDays(out, 0);
    expect(days.playRows.get("2026-12-03")?.map((r) => r.source)).toEqual(["Playlist Y", "Album X"]);
    expect(days.rows.get("2026-12-03")?.[0].source).toBe("Playlist Y");
    expect(days.rows.get("2026-12-03")?.[0].plays).toBe(2);
  });
  it("H4: re-applying the delta adds nothing (same plays reference)", () => {
    expect(patchHistoryPayload(out, delta).plays).toBe(out.plays);
  });
  it("the held play shares its source with the delta's older play: the rank rule lands the rest newest first", () => {
    // Held: the 12:00:10 play from Album X. The delta brings a newer play from Album X and a
    // newest from Playlist Z; the store holds Z, X, X.
    const shared = {
      images: [], albums: [], sources: ["Album X"],
      tracks: [["Song", "Artist", -1, -1, 90_000]] as [string, string, number, number, number][],
      plays: [[0, MIN("2026-12-03T12:00:10Z"), 0]] as [number, number, number][],
    };
    const sharedDelta = [
      row("2026-12-03T12:00:55Z", "Playlist Z"),
      row("2026-12-03T12:00:30Z", "Album X"),
      row("2026-12-03T12:00:10Z", "Album X"),
    ];
    const got = patchHistoryPayload(shared, sharedDelta);
    const days = buildDays(got, 0);
    expect(days.playRows.get("2026-12-03")?.map((r) => r.source)).toEqual(["Playlist Z", "Album X", "Album X"]);
    expect(days.rows.get("2026-12-03")?.[0].source).toBe("Playlist Z");
    expect(patchHistoryPayload(got, sharedDelta).plays).toBe(got.plays);
  });
});
