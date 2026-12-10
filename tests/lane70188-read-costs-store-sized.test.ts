// Lane 70188 (findings 70146-2 and 70146-3, from audit lane 70146's
// tests/lane70146-read-costs.test.ts rows 70146-2 and 70146-3). What three read paths charge
// the usage ledger, on a store whose sizes are known by construction:
//   tracks 42 (40 songs t00-t39, plus d0 = t00's song under a second id and d1 = t01's song in
//   other letter case), playlists 4 (P0-P3, track_count 25 each), playlist_tracks 100 (25 a
//   playlist; P3's last two are d0 and d1, so 40 distinct songs), saved_tracks 30.
// 70146-2: library_payload charged 2 x memberships only, though readLibraryIndex also walks
// saved_tracks with a tracks probe each and reads the playlists list. 70146-3:
// unique_song_count and playlist_rewrite charged the Aug 6 calibration store (30,654 and
// 30,834) whatever store ran. Each charge is fire-and-forget (afterResponse runs at once
// outside a request), so each row waits for the reader's call count to move.
import { beforeAll, describe, expect, it } from "vitest";
import { ledgerAdd } from "@/lib/db";
import { ownerStore } from "./owner-store";
import { q, store } from "./lane8111-helpers";

const owner = ownerStore();
const MEMBERS = 100;
const SAVED = 30;
const PLAYLISTS = 4;
const SONGS = 40;

async function seed() {
  await owner.getLastSync(); // the open builds the schema
  const stmts: { sql: string; args: (string | number | null)[] }[] = [];
  const add = (sql: string, args: (string | number | null)[]) => void stmts.push({ sql, args });
  const id = (i: number) => `t${String(i).padStart(2, "0")}`;
  const track = "INSERT INTO tracks (id, name, artist, uri, duration_ms) VALUES (?,?,?,?,?)";
  for (let i = 0; i < SONGS; i++) add(track, [id(i), `S${i}`, `A${i % 10}`, `spotify:track:${id(i)}`, 200_000]);
  add(track, ["d0", "S0", "A0", "spotify:track:d0", 200_000]);
  add(track, ["d1", "s1", "a1", "spotify:track:d1", 200_000]);
  for (let p = 0; p < PLAYLISTS; p++) {
    add("INSERT INTO playlists (id, name, owner_id, image, track_count, position) VALUES (?,?,?,?,?,?)", [
      `P${p}`, `Playlist ${p}`, "me", `img-${p}`, 25, p,
    ]);
    for (let k = 0; k < 25; k++) {
      const tid = p === 3 && k === 23 ? "d0" : p === 3 && k === 24 ? "d1" : id((p * 10 + k) % SONGS);
      add("INSERT INTO playlist_tracks (playlist_id, position, track_id) VALUES (?,?,?)", [`P${p}`, k, tid]);
    }
  }
  for (let i = 0; i < SAVED; i++)
    add("INSERT INTO saved_tracks (track_id, added_at, position) VALUES (?,?,?)", [id(i), "2026-10-01T00:00:00Z", i]);
  const c = store();
  await c.batch(stmts, "write");
  c.close();
}

async function ledger(reader: string): Promise<{ calls: number; rows: number }> {
  const r = await q(
    "SELECT coalesce(sum(calls), 0) AS calls, coalesce(sum(modeled_rows), 0) AS rows FROM usage_ledger WHERE reader = ?",
    [reader],
  );
  return { calls: Number(r[0].calls), rows: Number(r[0].rows) };
}

/** Wait up to 2 s for the reader's call count to move past `from`; the rows charged since. */
async function chargedSince(reader: string, from: { calls: number; rows: number }) {
  for (let i = 0; i < 100; i++) {
    const now = await ledger(reader);
    if (now.calls > from.calls) return { calls: now.calls - from.calls, rows: now.rows - from.rows };
    await new Promise((r) => setTimeout(r, 20));
  }
  return { calls: 0, rows: 0 };
}

beforeAll(async () => {
  await seed();
  await ledgerAdd("lane70188_open", 0); // opens the telemetry schema (usage_ledger) on the shared file
  const n = async (sql: string) => Number((await q(sql))[0].n);
  expect(await n("SELECT COUNT(*) AS n FROM playlist_tracks")).toBe(MEMBERS);
  expect(await n("SELECT COUNT(*) AS n FROM saved_tracks")).toBe(SAVED);
  expect(await n("SELECT sum(track_count) AS n FROM playlists")).toBe(MEMBERS);
});

describe("70146-2: library_payload counts the saved-tracks walk and the playlists list", () => {
  it("charges 2 x 100 memberships + 2 x 30 saved + 4 playlists = 264 (main charged 200)", async () => {
    const from = await ledger("library_payload");
    const index = await owner.getLibraryIndex(null);
    const got = await chargedSince("library_payload", from);
    expect(index.playlists).toHaveLength(PLAYLISTS);
    expect(got).toEqual({ calls: 1, rows: 2 * MEMBERS + 2 * SAVED + PLAYLISTS });
  });
});
