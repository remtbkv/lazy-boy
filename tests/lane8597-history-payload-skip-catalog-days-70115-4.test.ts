// Lane 8597, finding 70115-4 (audit lane 70115): Home's day list built from the history payload
// showed the backfill catalog on the sentinel's local day. readHistoryIndex keeps catalog rows
// (context_type = 'backfill'; search shows them, as db.ts's NOT_BACKFILL note says), and
// buildDays grouped every payload play into its day, where getPlaysByDay and getDailyStats leave
// them out. The payload now marks a catalog play with a fourth tuple slot and buildDays skips it.
//
// Real db.ts over the throwaway local store (tests/setup.ts); the catalog rows are written the way
// scripts/backfill-scan.mjs writes them, through a raw connection to the same file.
import { beforeAll, describe, expect, it } from "vitest";
import type { PlayRecord, TrackStats } from "@/lib/db";
import { buildDays, type HistoryPayload } from "@/lib/history-days";
import { ownerStore } from "./owner-store";
import { rawClient, resetStore } from "./adversarial/helpers";

const store = ownerStore();
const SENTINEL = "2026-05-30T00:00:00.000Z"; // 8 PM May 29 in New York
const NY = -240; // EDT in May
const DAY = "2026-05-29";

const rec = (id: string, playedAt: string): PlayRecord => ({
  trackId: id, name: `Song ${id}`, artist: "Artist", uri: `spotify:track:${id}`, album: null, albumImage: null,
  durationMs: 180_000, playedAt, contextType: null, contextUri: null,
});

/** What a day row shows, without the fields only one path fills (id, uri). */
const shown = (r: TrackStats) => [r.name, r.plays, r.lastPlayed.slice(0, 16), r.source];

describe("70115-4: the history payload's day list leaves out catalog plays, as getPlaysByDay does", () => {
  beforeAll(async () => {
    await resetStore();
    // A real play at 10 PM May 29 New York, two hours after the sentinel instant, and one at
    // 8 AM that day of a song the catalog also holds (an older real play, as an import writes).
    await store.recordPlays([rec("real", "2026-05-30T02:00:00.000Z"), rec("old", "2026-05-29T12:00:00.000Z")]);
    const raw = await rawClient();
    for (const id of ["cat1", "cat2"]) {
      await raw.execute({
        sql: "INSERT INTO tracks (id, name, artist, uri, album, album_image, duration_ms) VALUES (?, ?, 'Old Artist', ?, NULL, NULL, 200000)",
        args: [id, `Catalog ${id}`, `spotify:track:${id}`],
      });
    }
    for (const id of ["cat1", "cat2", "old"]) {
      await raw.execute({
        sql: `INSERT OR IGNORE INTO plays (track_id, played_at, context_type, context_uri, ctx_orphan)
              VALUES (?, ?, 'backfill', NULL, 0)`,
        args: [id, SENTINEL],
      });
    }
    // 70475-3, lane 70570: the file's first store open (resetStore) plus seeding; 0.1-7.5 s alone at load 28-145, past the 10 s hook default in full runs.
  }, 60_000);

  it("control: the strip and the day's rows count the two real plays", async () => {
    const card = (await store.getDailyStats(NY, 100000)).find((d) => d.day === DAY);
    expect(card?.plays).toBe(2);
    expect((await store.getPlaysByDay(DAY, NY)).map((r) => r.name).sort()).toEqual(["Song old", "Song real"]);
  });

  it("control: the payload still carries every catalog play, so search keeps them", async () => {
    const hist = (await store.getHistoryIndex(null)) as unknown as HistoryPayload;
    const names = hist.plays.map(([t]) => hist.tracks[t][0]).sort();
    expect(names).toEqual(["Catalog cat1", "Catalog cat2", "Song old", "Song old", "Song real"]);
  });

  it("the day list built from the payload shows the same rows as getPlaysByDay", async () => {
    const hist = (await store.getHistoryIndex(null)) as unknown as HistoryPayload;
    const mem = buildDays(hist, NY);
    const memRows = (mem.rows.get(DAY) ?? []).map(shown).sort();
    const serverRows = (await store.getPlaysByDay(DAY, NY)).map(shown).sort();
    console.log("memory day rows", JSON.stringify(memRows), "server day rows", JSON.stringify(serverRows),
      "memory per-play rows", (mem.playRows.get(DAY) ?? []).length);
    expect(memRows).toEqual(serverRows);
    expect((mem.playRows.get(DAY) ?? []).map((r) => r.name).sort()).toEqual(["Song old", "Song real"]);
  });

  it("a catalog play at the head of the payload does not name the newest day", () => {
    const hist: HistoryPayload = {
      images: [], albums: [], sources: ["backfill"],
      tracks: [["Catalog", "A", -1, -1, 0], ["Real", "A", -1, -1, 0]],
      plays: [[0, Date.parse("2026-06-02T12:00:00Z") / 60000, 0, 1], [1, Date.parse("2026-06-01T12:00:00Z") / 60000, -1]],
    };
    const mem = buildDays(hist, 0);
    expect(mem.newest).toBe("2026-06-01");
    expect([...mem.rows.keys()]).toEqual(["2026-06-01"]);
  });
});
