// Lane 70512 (hand mutants over db.ts's search-payload sections). A known answer for the whole
// history payload (readHistoryIndex): plays newest first (HistoryTrack's doc, and buildDays reads
// "Plays arrive newest-first"), each play's minute the epoch minute it STARTED in (floored, so a
// play at 10:00:59 is in 10:00, as the day list renders it), a song's length in ms (0 when the
// store has none), and the catalog mark only on a 'backfill' play. Over the throwaway local
// SQLite file (tests/setup.ts).
import { beforeAll, describe, expect, it } from "vitest";
import type { HistoryIndex } from "@/lib/db";
import { ownerStore } from "./owner-store";
import { play, rawClient, resetStore } from "./adversarial/helpers";

const store = ownerStore();
const minute = (iso: string) => Date.parse(iso) / 60_000;
let idx: HistoryIndex;

beforeAll(async () => {
  await resetStore();
  await store.recordPlays([
    play("a", "2026-12-09T10:00:59.000Z", 200_000),
    play("b", "2026-12-09T10:10:00.000Z", null),
    play("a", "2026-12-09T10:20:30.000Z", 200_000),
  ]);
  // A catalog play written as the backfill scripts write it (context_type 'backfill').
  const c = await rawClient();
  await c.execute(
    `INSERT INTO plays (track_id, played_at, context_type, context_uri)
     VALUES ('b', '2026-05-30T00:00:00.000Z', 'backfill', NULL)`,
  );
  idx = await store.getHistoryIndex(null);
}, 120_000);

describe("lane 70512: the history payload, known answer", () => {
  it("plays newest first, each at its floored start minute", () => {
    const named = idx.plays.map(([t, m]) => [idx.tracks[t][0], m]);
    expect(named).toEqual([
      ["Song a", minute("2026-12-09T10:20:00.000Z")],
      ["Song b", minute("2026-12-09T10:10:00.000Z")],
      ["Song a", minute("2026-12-09T10:00:00.000Z")],
      ["Song b", minute("2026-05-30T00:00:00.000Z")],
    ]);
  });

  it("one track row per song with its length, 0 when the store has none", () => {
    const byName = Object.fromEntries(idx.tracks.map((t) => [t[0], t[4]]));
    expect(byName).toEqual({ "Song a": 200_000, "Song b": 0 });
  });

  it("only the backfill play carries the catalog mark", () => {
    expect(idx.plays.map((p) => p[3] ?? 0)).toEqual([0, 0, 0, 1]);
  });
});
