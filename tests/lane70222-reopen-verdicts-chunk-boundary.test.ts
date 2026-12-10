// Lane 70222 (finding 70156-5, from lane 70156's hand mutant R03): reopenVerdictStmts re-opens the verdicts of songs whose duration
// just landed in chunks of 500 ids (src/lib/db.ts). No test held the chunking: a slice that
// drops one id per chunk (`ids.slice(i, i + 499)`) passed every suite, because every test lands
// one or two durations at a time. A library scan over a large playlist or Liked Songs after an
// Extended Streaming History import (scripts/import-extended-history.mjs writes NULL durations)
// lands hundreds at once.
//
// Known answer: each of 501 imported songs (200 s) was filed 45 s after its predecessor's end,
// 22.5% of the song, a skip (SKIP_FRACTION 0.4), but was ruled 0 from its unknown duration. One
// storeSavedTracks call lands all 501 durations; every one of the 501 plays must then read 1.
// Control: the same scan over 2 songs.
//
// Real store (tests/setup.ts), no Spotify. The import's result is planted with SQL, as the
// adversarial suite plants verdicts.
import { beforeEach, describe, expect, it } from "vitest";
import { isSkip } from "@/lib/skip-rule";
import { ownerStore } from "./owner-store";
import { rawClient, resetStore } from "./adversarial/helpers";

const store = ownerStore();
const T0 = Date.parse("2026-07-08T00:00:00.000Z");
const STEP = 300_000; // a play every 5 minutes: predecessor (a 200 s known song) then the import

const track = (id: string) => ({
  id,
  artist: "Artist",
  title: `Song ${id}`,
  uri: `spotify:track:${id}`,
  album: "Album",
  albumImage: null,
  durationMs: 200_000,
});

/** n imported songs: a known 200 s predecessor ends, the imported song ends 45 s later. */
async function plantImported(n: number): Promise<string[]> {
  const c = await rawClient();
  const ids: string[] = [];
  const stmts = [];
  for (let i = 0; i < n; i++) {
    const at = T0 + i * STEP;
    const prev = `prev${i}`;
    const id = `imp${String(i).padStart(4, "0")}`;
    ids.push(id);
    stmts.push(
      { sql: "INSERT INTO tracks (id, name, artist, uri, duration_ms) VALUES (?, ?, 'Artist', ?, 200000)", args: [prev, `Song ${prev}`, `spotify:track:${prev}`] },
      { sql: "INSERT INTO tracks (id, name, artist, uri, duration_ms) VALUES (?, ?, 'Artist', ?, NULL)", args: [id, `Song ${id}`, `spotify:track:${id}`] },
      { sql: "INSERT INTO plays (track_id, played_at, skipped, ctx_orphan) VALUES (?, ?, 0, 0)", args: [prev, new Date(at).toISOString()] },
      { sql: "INSERT INTO plays (track_id, played_at, skipped, ctx_orphan) VALUES (?, ?, 0, 0)", args: [id, new Date(at + 45_000).toISOString()] },
    );
  }
  await c.batch(stmts, "write");
  return ids;
}

async function skippedOf(ids: string[]): Promise<number[]> {
  const c = await rawClient();
  const res = await c.execute(
    `SELECT skipped FROM plays WHERE track_id LIKE 'imp%' ORDER BY track_id`,
  );
  expect(res.rows.length).toBe(ids.length);
  return res.rows.map((r) => Number(r.skipped));
}

describe("70156-5 (R03): a scan landing more than 500 durations re-rules every imported play", () => {
  beforeEach(resetStore);

  it("known answer: 45 s of a 200 s song is a skip", () => {
    expect(isSkip("2026-07-08T00:00:00.000Z", "2026-07-08T00:00:45.000Z", 200_000)).toBe(1);
  });

  it("control: 2 songs", async () => {
    const ids = await plantImported(2);
    await store.storeSavedTracks(ids.map(track));
    expect(await skippedOf(ids)).toEqual([1, 1]);
  });

  it("501 songs in one scan: all 501 plays read skipped", async () => {
    const ids = await plantImported(501);
    await store.storeSavedTracks(ids.map(track));
    const got = await skippedOf(ids);
    const missed = ids.filter((_, i) => got[i] !== 1);
    console.log(`501 imported plays: ${got.filter((v) => v === 1).length} re-ruled skipped, missed ${JSON.stringify(missed)}`);
    expect(missed).toEqual([]);
  });
});
