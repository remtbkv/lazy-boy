// Lane 70148, finding 8600-2 (audit lane 8600, after lane 8597's ac61db9): Home's day-scoped
// search counted catalog (backfill) plays as plays that day. Lane 8597 marked a catalog play with
// a fourth slot in the history payload and buildDays skips it, but den-home's buildEntries kept
// three slots, so with the sentinel's day (May 29 in New York) picked while searching, a
// catalog-only song listed "×1" beside a day list that leaves it out. db.ts's NOT_BACKFILL note:
// catalog plays are EXCLUDED from every listening counter and INCLUDED in the search payloads.
// The entry's play now carries the mark and scopeToDay drops marked plays; an unscoped search
// keeps them.
//
// Real db.ts over the throwaway local store (tests/setup.ts), catalog rows written raw as
// scripts/backfill-scan.mjs writes them (lane 8597's setup); den-home's buildEntries and
// scopeToDay run over the payload getHistoryIndex serves.
import { beforeAll, describe, expect, it } from "vitest";
import type { PlayRecord } from "@/lib/db";
import type { HistoryPayload } from "@/lib/history-days";
import { buildEntries, scopeToDay } from "@/app/(app)/home/den-home";
import { ownerStore } from "./owner-store";
import { rawClient, resetStore } from "./adversarial/helpers";

const store = ownerStore();
const SENTINEL = "2026-05-30T00:00:00.000Z"; // 8 PM May 29 in New York
const NY = -240; // EDT in May: minutes east of UTC, what den-home passes as -getTimezoneOffset()
const DAY = "2026-05-29";

const rec = (id: string, playedAt: string): PlayRecord => ({
  trackId: id, name: `Song ${id}`, artist: "Artist", uri: `spotify:track:${id}`, album: null, albumImage: null,
  durationMs: 180_000, playedAt, contextType: null, contextUri: null,
});

type Entries = ReturnType<typeof buildEntries>;
/** What a search row shows for a song: its name and its play count ("×N"). */
const counts = (entries: Entries) =>
  entries.map((e) => [e.name, e.plays.length] as const).sort((a, b) => a[0].localeCompare(b[0]));

describe("8600-2: Home's day-scoped search leaves out catalog plays, as the day list does", () => {
  let hist: HistoryPayload;
  beforeAll(async () => {
    await resetStore();
    // A real play at 10 PM May 29 New York, and one at 8 AM that day of a song the catalog also holds.
    await store.recordPlays([rec("real", "2026-05-30T02:00:00.000Z"), rec("old", "2026-05-29T12:00:00.000Z")]);
    const raw = await rawClient();
    await raw.execute({
      sql: "INSERT INTO tracks (id, name, artist, uri, album, album_image, duration_ms) VALUES (?, ?, 'Old Artist', ?, NULL, NULL, 200000)",
      args: ["cat1", "Catalog cat1", "spotify:track:cat1"],
    });
    for (const id of ["cat1", "old"]) {
      await raw.execute({
        sql: `INSERT OR IGNORE INTO plays (track_id, played_at, context_type, context_uri, ctx_orphan)
              VALUES (?, ?, 'backfill', NULL, 0)`,
        args: [id, SENTINEL],
      });
    }
    hist = (await store.getHistoryIndex(null)) as unknown as HistoryPayload;
    // 70475-1, lane 70570: the file's first store open (resetStore) plus seeding; 0.6-6.5 s alone at load 50-140, past the 10 s hook default in full runs.
  }, 60_000);

  it("control: the day list counts only the two real plays on that day", async () => {
    expect((await store.getPlaysByDay(DAY, NY)).map((r) => [r.name, r.plays])).toEqual(
      expect.arrayContaining([["Song old", 1], ["Song real", 1]]),
    );
    expect((await store.getPlaysByDay(DAY, NY)).length).toBe(2);
  });

  it("control: an unscoped search keeps every catalog play", () => {
    expect(counts(buildEntries(null, hist))).toEqual([
      ["Catalog cat1", 1],
      ["Song old", 2],
      ["Song real", 1],
    ]);
  });

  it("a search scoped to the sentinel's day counts only real plays", () => {
    const scoped = buildEntries(null, hist)
      .map(scopeToDay(DAY, NY))
      .filter((e): e is Entries[number] => e !== null);
    expect(counts(scoped)).toEqual([
      ["Song old", 1],
      ["Song real", 1],
    ]);
  });
});
