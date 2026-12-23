// Lane 70780: hand mutants over history-days.ts and history-patch.ts after ac61db93 (the catalog
// slot) and ebc6cad4 (same-minute replays). Each case passes at local main and fails on the
// mutant it names; pure functions only, no store, no fetch.
import { describe, expect, it } from "vitest";
import { buildDays, type HistoryPayload } from "@/lib/history-days";
import { patchHistoryPayload, type NewPlayRow } from "@/lib/history-patch";

const MIN = (isoZ: string) => Math.floor(Date.parse(isoZ) / 60000);
type Track = [string, string, number, number, number];
const row = (name: string, lastPlayed: string, source: string | null = null): NewPlayRow =>
  ({ name, artist: "Artist", album: null, albumImage: null, durationMs: 90_000, lastPlayed, source });

describe("buildDays: the catalog slot and the From pick", () => {
  it("G1 (M1): a catalog play in the middle of the payload does not stop the From pick for songs played before it", () => {
    // Newest first, as readHistoryIndex orders them: a real play after the May 30 sentinel, the
    // sentinel's catalog play, then a real play from an imported year before it.
    const hist: HistoryPayload = {
      images: [], albums: [], sources: ["Mix A", "Catalog", "Old Playlist"],
      tracks: [["A", "Artist", -1, -1, 0], ["B", "Artist", -1, -1, 0], ["C", "Artist", -1, -1, 0]] as Track[],
      plays: [
        [0, MIN("2026-12-01T12:00:00Z"), 0],
        [1, MIN("2026-05-30T12:00:00Z"), 1, 1],
        [2, MIN("2025-03-01T12:00:00Z"), 2],
      ],
    };
    const days = buildDays(hist, 0);
    expect(days.rows.get("2025-03-01")?.map((r) => [r.name, r.source])).toEqual([["C", "Old Playlist"]]);
    expect(days.rows.has("2026-05-30")).toBe(false);
  });

  it("G2 (M8): a context-less newest play makes the day row's From empty, as SELECT_TRACK's pick does", () => {
    // db.ts SELECT_TRACK ranks by catalog, then skipped, then played_at DESC: a NULL context on
    // the newest play wins (70114-1), so the server row reads "—" and so must the memory row.
    const hist: HistoryPayload = {
      images: [], albums: [], sources: ["Playlist X"],
      tracks: [["A", "Artist", -1, -1, 0]] as Track[],
      plays: [
        [0, MIN("2026-12-01T13:00:00Z"), -1],
        [0, MIN("2026-12-01T12:00:00Z"), 0],
      ],
    };
    const days = buildDays(hist, 0);
    expect(days.rows.get("2026-12-01")?.[0].source).toBeNull();
    expect(days.playRows.get("2026-12-01")?.map((r) => r.source)).toEqual([null, "Playlist X"]);
  });
});

describe("patchHistoryPayload: merge and dedupe", () => {
  it("G3 (M10, M16): a payload already holding two same-minute plays of one song takes nothing from a re-delivery of both", () => {
    const hist = {
      images: [], albums: [], sources: [],
      tracks: [["A", "Artist", -1, -1, 90_000]] as Track[],
      plays: [[0, MIN("2026-12-03T12:00:50Z"), -1], [0, MIN("2026-12-03T12:00:05Z"), -1]] as [number, number, number][],
    };
    const out = patchHistoryPayload(hist, [row("A", "2026-12-03T12:00:50Z"), row("A", "2026-12-03T12:00:05Z")]);
    expect(out.plays).toBe(hist.plays);
    expect(buildDays(out, 0).rows.get("2026-12-03")?.[0].plays).toBe(2);
  });

  it("G4 (M15): a delta play one minute older than the payload's head is merged behind it", () => {
    const hist = {
      images: [], albums: [], sources: [],
      tracks: [["A", "Artist", -1, -1, 90_000]] as Track[],
      plays: [[0, MIN("2026-12-03T05:00:10Z"), -1]] as [number, number, number][],
    };
    const out = patchHistoryPayload(hist, [row("B", "2026-12-03T04:59:10Z")]);
    expect(out.plays.map(([, m]) => m)).toEqual([MIN("2026-12-03T05:00:10Z"), MIN("2026-12-03T04:59:10Z")]);
    // In New York (-300) the head play ended at 00:00:10 on Dec 3 and the delta play at 23:59:10 on
    // Dec 2: `newest` is the head's day, and the day list keeps each play on the day it ended.
    const days = buildDays(out, -300);
    expect(days.newest).toBe("2026-12-03");
    expect(days.playRows.get("2026-12-02")?.map((r) => r.name)).toEqual(["B"]);
  });
});
