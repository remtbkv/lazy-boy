// Lane 71375, finding 71326-1: src/lib/history-patch.ts:185 `trackAt.set(key, t);` was held by no
// test (lane 71326's mutant M22 dropped it and passed the full suite). It records the tuple a new
// song's first landed play pushed, so a second play of that song in the same delta reuses it: one
// tuple per name and artist, as the server-built payload keeps (db.ts readHistoryIndex). Without it
// each play pushes its own tuple, and the per-play day rows (history-days.ts) read each play's own.
import { describe, expect, it } from "vitest";
import { patchHistoryPayload, type NewPlayRow } from "@/lib/history-patch";

const row = (lastPlayed: string): NewPlayRow =>
  ({ name: "Song", artist: "Artist", album: null, albumImage: null, durationMs: 200_000, lastPlayed, source: null });

describe("71326-1: two plays of one new song in one delta share one track tuple", () => {
  it("an empty payload patched with the 18:05:10 and 18:01:10 plays holds one tuple, both plays at track 0", () => {
    const empty = { images: [], albums: [], sources: [], tracks: [], plays: [] };
    const out = patchHistoryPayload(empty, [row("2026-12-17T18:05:10Z"), row("2026-12-17T18:01:10Z")]);
    expect(out.tracks.length).toBe(1);
    expect(out.plays.length).toBe(2);
    expect(out.plays.map(([t]) => t)).toEqual([0, 0]);
  });
});
