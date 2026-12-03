// Lane 8026, finding 8026-3: patchHistoryPayload dedupes on (identity, epoch minute), so a second
// play of the SAME song ending in the same minute as one the payload (or the delta) already holds
// is dropped. history-actions.ts:168-171 re-delivers the boundary minute precisely so "a second
// play landing in the SAME minute the client already holds" reaches the client (T2.5), and the
// server payload (db.ts readHistoryIndex) carries one tuple per play, so the patched copy holds
// one play fewer than the next cold load. Real store for the server half (throwaway SQLite file,
// tests/setup.ts); no fetch, no Spotify.
import { describe, expect, it } from "vitest";
import { patchHistoryPayload, type NewPlayRow } from "@/lib/history-patch";
import { buildDays } from "@/lib/history-days";
import { ownerStore } from "./owner-store";

const MIN = (isoZ: string) => Math.floor(Date.parse(isoZ) / 60000);
const row = (lastPlayed: string): NewPlayRow =>
  ({ name: "Song", artist: "Artist", album: null, albumImage: null, durationMs: 200_000, lastPlayed, source: null });

describe("8026-3: two plays of one song ending in one minute are two plays", () => {
  it("the payload holds the 12:00:05 play; the >= delta re-delivers it with a 12:00:50 replay: the patch adds the replay", () => {
    const hist = { images: [], albums: [], sources: [], tracks: [["Song", "Artist", -1, -1, 200_000]] as [string, string, number, number, number][], plays: [[0, MIN("2026-12-03T12:00:05Z"), -1]] as [number, number, number][] };
    const out = patchHistoryPayload(hist, [row("2026-12-03T12:00:50Z"), row("2026-12-03T12:00:05Z")]);
    expect(out.plays.length).toBe(2);
  });
  it("both plays new in one delta: both land, and the day row counts 2", () => {
    const empty = { images: [], albums: [], sources: [], tracks: [], plays: [] };
    const out = patchHistoryPayload(empty, [row("2026-12-03T12:00:50Z"), row("2026-12-03T12:00:05Z")]);
    expect(buildDays(out, 0).rows.get("2026-12-03")?.[0].plays).toBe(2);
  });
  it("control: the server payload built from the same two stored plays carries both", async () => {
    const store = ownerStore();
    const p = (playedAt: string) => ({ trackId: "t1", name: "Song", artist: "Artist", uri: "spotify:track:t1", album: null, albumImage: null, durationMs: 50_000, playedAt, contextType: null, contextUri: null });
    await store.recordPlays([p("2026-12-03T12:00:05.000Z"), p("2026-12-03T12:00:50.000Z")]);
    const rows = await store.searchHistory("", 50);
    expect(rows.filter((r) => r.name === "Song").length).toBe(2);
  });
});
