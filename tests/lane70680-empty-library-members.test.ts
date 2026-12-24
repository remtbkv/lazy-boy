// Lane 70680 (finding 70643-1, test from lane 70643). c3bd014c (finding 70201-2) made a counted
// 0 win for the plays size: an empty store's linear charges are sized at 0, not the calibration.
// Its twin from 47351248 (lane 70200), modeledLibraryMembers, treated 0 as "never counted":
// `if (members > 0) return members;` then `return CALIBRATION.libraryMembers;`. So a library
// with Liked Songs and no playlist memberships, whose unique-song scan recorded members 0,
// had every getLibraryTracks charged 3 x 15,327 = 45,981 membership rows it never read.
// Store: 20 tracks, 20 saved tracks, no playlists, no memberships.
import { beforeAll, describe, expect, it } from "vitest";
import { ledgerAdd } from "@/lib/db";
import { CALIBRATION, libraryTracksRows } from "@/lib/read-costs";
import { ownerStore } from "./owner-store";
import { q, store } from "./lane8111-helpers";

const owner = ownerStore();
const SAVED = 20;

async function ledger(reader: string): Promise<{ calls: number; rows: number }> {
  const r = await q(
    "SELECT coalesce(sum(calls), 0) AS calls, coalesce(sum(modeled_rows), 0) AS rows FROM usage_ledger WHERE reader = ?",
    [reader],
  );
  return { calls: Number(r[0].calls), rows: Number(r[0].rows) };
}

async function chargedSince(reader: string, from: { calls: number; rows: number }) {
  for (let i = 0; i < 100; i++) {
    const now = await ledger(reader);
    if (now.calls > from.calls) return { calls: now.calls - from.calls, rows: now.rows - from.rows };
    await new Promise((r) => setTimeout(r, 20));
  }
  return { calls: 0, rows: 0 };
}

beforeAll(async () => {
  await owner.getLastSync(); // the open builds the schema
  const stmts: { sql: string; args: (string | number | null)[] }[] = [];
  for (let i = 0; i < SAVED; i++) {
    stmts.push({
      sql: "INSERT INTO tracks (id, name, artist, uri, duration_ms) VALUES (?,?,?,?,?)",
      args: [`s${i}`, `S${i}`, `A${i}`, `spotify:track:s${i}`, 200_000],
    });
    stmts.push({
      sql: "INSERT INTO saved_tracks (track_id, added_at, position) VALUES (?,?,?)",
      args: [`s${i}`, "2026-10-01T00:00:00Z", i],
    });
  }
  stmts.push({ sql: "INSERT INTO meta (key, value) VALUES ('me_id', 'me')", args: [] });
  const c = store();
  await c.batch(stmts, "write");
  c.close();
  await ledgerAdd("lane70680_open", 0); // opens usage_ledger on the shared file
});

describe("70643-1: a counted empty library is charged at 0 memberships", () => {
  it("the unique-song scan records members 0", async () => {
    // The count is the Liked Songs since lane 72720 (own playlists plus Liked Songs, call 25 C); members stays 0.
    expect(await owner.recomputeUniqueSongCount()).toBe(SAVED);
    const v = await q("SELECT value FROM meta WHERE key = 'unique_song_count'");
    expect(JSON.parse(String(v[0].value)).members).toBe(0);
  });
  it("getLibraryTracks is charged 2 x the saved rows, no membership half", async () => {
    await owner.recomputeUniqueSongCount();
    const from = await ledger("library_tracks");
    const rows = await owner.getLibraryTracks("nothing", "nothing");
    const got = await chargedSince("library_tracks", from);
    console.log(
      `getLibraryTracks returned ${rows.length}; library_tracks charged ${got.rows}; ` +
        `at 0 members ${libraryTracksRows(0, rows.length)}; at the calibration ${libraryTracksRows(CALIBRATION.libraryMembers, rows.length)}`,
    );
    expect(rows.length).toBe(SAVED);
    expect(got).toEqual({ calls: 1, rows: libraryTracksRows(0, SAVED) });
  });
});

describe("control: a store never scanned keeps the calibration fallback", () => {
  it("with no unique_song_count row the charge uses CALIBRATION.libraryMembers", async () => {
    await q("DELETE FROM meta WHERE key = 'unique_song_count'");
    const from = await ledger("library_tracks");
    await owner.getLibraryTracks("nothing", "nothing");
    const got = await chargedSince("library_tracks", from);
    expect(got).toEqual({ calls: 1, rows: libraryTracksRows(CALIBRATION.libraryMembers, SAVED) });
  });
  it("a row from before lane 70200, with no members key, keeps the calibration (finding 70681-1)", async () => {
    await q("INSERT OR REPLACE INTO meta (key, value) VALUES ('unique_song_count', ?)", [
      JSON.stringify({ n: 0, seq: null }),
    ]);
    const from = await ledger("library_tracks");
    await owner.getLibraryTracks("nothing", "nothing");
    const got = await chargedSince("library_tracks", from);
    expect(got).toEqual({ calls: 1, rows: libraryTracksRows(CALIBRATION.libraryMembers, SAVED) });
  });
  it("a non-numeric members (the string \"0\") keeps the calibration (finding 70681-1)", async () => {
    await q("INSERT OR REPLACE INTO meta (key, value) VALUES ('unique_song_count', ?)", [
      JSON.stringify({ n: 0, seq: null, members: "0" }),
    ]);
    const from = await ledger("library_tracks");
    await owner.getLibraryTracks("nothing", "nothing");
    const got = await chargedSince("library_tracks", from);
    expect(got).toEqual({ calls: 1, rows: libraryTracksRows(CALIBRATION.libraryMembers, SAVED) });
  });
});
