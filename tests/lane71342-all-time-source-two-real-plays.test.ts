// Lane 71397, finding 71342-1: buildAllTime's source is the latest non-catalog play's
// (memory-rows.ts:15-16) when two real plays sit behind a newer catalog play. Pins
// src/app/(app)/home/memory-rows.ts:37 `realSource.add(key);`: without it the older real play
// overwrites the source. Extends "takes the source from a real play behind two newer catalog
// plays" in tests/lane71031-all-time-from-memory-70992-5.test.ts, which has one real play.
import { describe, expect, it } from "vitest";
import { type HistoryPayload } from "@/lib/history-days";
import * as memoryRows from "@/app/(app)/home/memory-rows";

const m = (s: string) => Date.parse(s) / 60000;

describe("buildAllTime: the all-time list out of the payload", () => {
  it("takes the source from the newest of two real plays behind a newer catalog play", () => {
    const hist: HistoryPayload = {
      images: [], albums: [], sources: ["Backfill", "Mix A", "Mix B"],
      tracks: [["Delta", "Dee", -1, -1, 0]],
      plays: [
        [0, m("2026-12-10T12:00:00Z"), 0, 1],
        [0, m("2026-12-09T12:00:00Z"), 1],
        [0, m("2026-12-08T12:00:00Z"), 2],
      ],
    };
    const [delta] = memoryRows.buildAllTime(hist);
    expect(delta.plays).toBe(3);
    expect(delta.source).toBe("Mix A");
  });
});
