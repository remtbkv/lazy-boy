// Lane 71251: hand mutants over memory-rows.ts and history-patch.ts since e604281e. Each case
// holds a promise a surviving mutant broke while every existing test stayed green. Pure
// functions; no store, no fetch.
// Landed by lane 71299 for findings 71251-1 (the default cap) and 71251-2 (the held play's index).
import { describe, expect, it } from "vitest";
import type { HistoryPayload } from "@/lib/history-days";
import { patchHistoryPayload, type NewPlayRow } from "@/lib/history-patch";
import * as memoryRows from "@/app/(app)/home/memory-rows";

const MIN = (isoZ: string) => Math.floor(Date.parse(isoZ) / 60000);

describe("71251-1: buildAllTime's default cap is the server's 300 (memory-rows.ts:9-11, :19)", () => {
  it("a payload of 301 songs gives Home's All time list 300 rows, as getAllTimePlays(300) does", () => {
    // den-home.tsx calls buildAllTime(history) with no limit, so the default is Home's cap.
    const t0 = MIN("2026-12-10T12:00:00Z");
    const hist: HistoryPayload = {
      images: [], albums: [], sources: [],
      tracks: Array.from({ length: 301 }, (_, i) => [`Song ${i}`, "Artist", -1, -1, 0] as [string, string, number, number, number]),
      plays: Array.from({ length: 301 }, (_, i) => [i, t0 - i, -1] as [number, number, number]),
    };
    const rows = memoryRows.buildAllTime(hist);
    expect(rows).toHaveLength(300);
    expect(rows[0].name).toBe("Song 0");
    expect(rows[299].name).toBe("Song 299");
  });
});

describe("71251-2: a rebuilt row keeps a held play's track index by source first, then by rank (history-patch.ts:89-91)", () => {
  const DAY = "2026-12-03";
  const r = (sec: number, source: string | null): NewPlayRow => ({
    name: "Song", artist: "Artist", album: null, albumImage: null, durationMs: 90_000,
    lastPlayed: `${DAY}T12:00:${String(sec).padStart(2, "0")}Z`, source,
  });
  const m = MIN(`${DAY}T12:00:10Z`);
  // One song under two ids: index 1 is the dual-id sibling with its own cover.
  const tracks = [
    ["Song", "Artist", 0, -1, 90_000],
    ["Song", "Artist", 1, -1, 90_000],
  ] as [string, string, number, number, number][];

  it("a held play with no source stays with the delta's source-less row, not a newer row from a new source (sourceAt's -2)", () => {
    const hist = { images: ["a.jpg", "b.jpg"], albums: [], sources: [], tracks, plays: [[1, m, -1]] as [number, number, number][] };
    const out = patchHistoryPayload(hist, [r(50, "Mix"), r(10, null)]);
    // The new Mix play takes the first index; the held source-less play keeps its sibling index.
    expect(out.sources).toEqual(["Mix"]);
    expect(out.plays).toEqual([[0, m, 0], [1, m, -1]]);
  });

  it("past a key's source matches, the next held play goes to the next row by rank (q.used >= q.pos.length)", () => {
    // Held, newest first: the X play on index 0, then a play on the sibling index whose source
    // read Y when the payload was built. The delta re-delivers the minute as X, X, Z.
    const hist = {
      images: ["a.jpg", "b.jpg"], albums: [], sources: ["X", "Y"], tracks,
      plays: [[0, m, 0], [1, m, 1]] as [number, number, number][],
    };
    const out = patchHistoryPayload(hist, [r(55, "X"), r(40, "X"), r(10, "Z")]);
    // Row 0 matches held X by source; row 1 (the second by rank) takes the second held play's
    // sibling index; row 2 lands on the first index.
    expect(out.plays).toEqual([[0, m, 0], [1, m, 0], [0, m, 2]]);
  });
});
