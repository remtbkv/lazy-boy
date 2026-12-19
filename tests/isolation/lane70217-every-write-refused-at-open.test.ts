// Finding 70154-1 (lane 70217, from lane 70154's planted-leak pass, mutants 9 and 10). The
// open's owner check stands in front of the first statement a UserStore method sends, through
// guardedClient's two doors in src/lib/db.ts: execute() and batch(). open.test.ts T8 points B at
// A's database and tries one read and two writes, all of which go out through execute(); no other
// test sent a first WRITE BATCH through batch(), so dropping `await openAlone(uid, dbName, c);`
// from batch() passed the isolation suite while B's batch landed in A's database
// (deletePlaylistFromDb, upsertStoredPlaylist, recordContexts, removeCachedPlaylistTrack).
// Here every write method of UserStore (user-store.test.ts's write fixtures) runs as B against
// A's seeded database, each on a fresh UserStore (a first open), and must be refused with
// owner-mismatch, leaving A's database row for row. The control: the methods whose first
// statement is a write batch (four, three since lane 71613 deleted deletePlaylistFromDb), run as A
// on A's own database at a first open, do write.
//
// Stubbed: next/server's after (the isolation report it defers is dropped). Real: db.ts against
// throwaway local files.
import { describe, expect, it, vi } from "vitest";

vi.mock("next/server", () => ({ after: () => {} }));

import { forUserAt, type UserStore } from "@/lib/db";
import { A, B, dumpDb, playlistOf, playOf, seedUser, trackOf, useUserFiles } from "./user-dbs";

const WRITES: Record<string, (s: UserStore) => Promise<unknown>> = {
  acquireLock: (s) => s.acquireLock("t1-lock", 60_000),
  checkPlayedAtConvention: (s) => s.checkPlayedAtConvention(),
  clearSpotifyTokens: (s) => s.clearSpotifyTokens(),
  rebuildHomePayload: (s) => s.rebuildHomePayload(),
  recomputeAllTimeStats: (s) => s.recomputeAllTimeStats(),
  recordContexts: (s) => s.recordContexts([{ uri: "spotify:album:x", name: "B-only-album-ctx", type: "album" }]),
  recordPlays: (s) => s.recordPlays([playOf("B", 5, 10)]),
  refreshAfterDurationArrivals: (s) => s.refreshAfterDurationArrivals(),
  removeCachedPlaylistTrack: (s) => s.removeCachedPlaylistTrack("pl-1", "spotify:track:t1"),
  setContextsFullCheckAt: (s) => s.setContextsFullCheckAt(),
  setHarvestGate: (s) => s.setHarvestGate({ lastActive: 1, lastHarvest: 2 }),
  setHealthMark: (s) => s.setHealthMark("daily_at", "1"),
  setLibraryScanAttemptAt: (s) => s.setLibraryScanAttemptAt(),
  setLibrarySyncedAt: (s) => s.setLibrarySyncedAt(),
  setSpotifyTokens: (s) => s.setSpotifyTokens({ accessToken: "B-only-at2", refreshToken: "B-only-rt2", expiresAt: 1 }),
  setUserTzOffset: (s) => s.setUserTzOffset(-300),
  storePlaylists: (s) => s.storePlaylists([playlistOf("B", "pl-2")], "B-only-me"),
  storePlaylistTracks: (s) => s.storePlaylistTracks("pl-1", [trackOf("B", 6)], "B-only-snap2"),
  storeSavedTracks: (s) => s.storeSavedTracks([trackOf("B", 7)]),
  upsertStoredPlaylist: (s) => s.upsertStoredPlaylist(playlistOf("B", "pl-3")),
};

// The methods whose first statement is a write batch (lane 70154's mutant 10 report; a fourth,
// deletePlaylistFromDb, was deleted by lane 71613, finding 70528-1).
const BATCH_FIRST = ["recordContexts", "removeCachedPlaylistTrack", "upsertStoredPlaylist"];

/** A new instance's view: the open is re-read on the next statement. */
function forgetOpens(): void {
  (globalThis as unknown as { __lbOpened?: Map<string, unknown> }).__lbOpened?.clear();
}

let n = 0;

describe("every write method, as B's first statement on A's database, is refused at the open", () => {
  useUserFiles();
  for (const [name, call] of Object.entries(WRITES)) {
    it(name, async () => {
      const db = `w-${++n}`;
      await seedUser(forUserAt(A, db), "A");
      const before = await dumpDb(db);
      await expect(call(forUserAt(B, db))).rejects.toMatchObject({ code: "owner-mismatch" });
      expect(await dumpDb(db), `${name} as B changed A's database`).toBe(before);
      // 70475-17, lane 70574: each case seeds a fresh file and dumps it twice; 520-9,614 ms alone at load 19-214, over 15 s in a full run.
    }, 60_000);
  }
});

describe("control: the same first write batch, as A on A's own database, writes", () => {
  for (const name of BATCH_FIRST) {
    it(name, async () => {
      const db = `own-${++n}`;
      await seedUser(forUserAt(A, db), "A");
      const before = await dumpDb(db);
      forgetOpens();
      await WRITES[name](forUserAt(A, db));
      expect(await dumpDb(db), `${name} as A left A's database as it was`).not.toBe(before);
    });
  }
});
