// T1 (PLAN.md §6.4): every method of UserStore, as A then as B, over the harness's three files:
// app.db, whose users rows name A's and B's files, and those two files. Each store is the one a
// request gets: the identity read names the user's file, then forUser(uid). Each method must
// leave the other user's database and app.db byte for byte (an ordered dump of every table) and
// return no other-user marker; its positive control is that a write changes its own user's
// database and a marker read returns its own user's marker. The fixture registry has one entry
// per method: a method with no fixture fails the suite.
import { beforeAll, describe, expect, it } from "vitest";
import { forUserAt, type UserStore } from "@/lib/db";
import {
  A,
  B,
  PLAY_DAY,
  dumpDb,
  nameDb,
  playOf,
  playlistOf,
  seedUser,
  signedIn,
  tagOf,
  trackOf,
  useUserFiles,
  type Tag,
} from "./user-dbs";

type Kind = "write" | "marker" | "read";
type Fixture = { kind: Kind; call: (s: UserStore, tag: Tag) => Promise<unknown>; why?: string };

/** Lists pl-1 public at the snapshot its seeded tracks were stored at, which marks them UNVOUCHED. */
const markPl1 = async (s: UserStore, t: Tag) => {
  const p = { ...playlistOf(t), ownerId: `${t}-only-me`, isPublic: true, snapshot: `${t}-only-snap` };
  await s.storePlaylists([p], `${t}-only-me`);
  return s.getUnvouchedStamp("pl-1", p.snapshot);
};

const FIXTURES: Record<string, Fixture> = {
  acquireLock: { kind: "write", call: (s) => s.acquireLock("t1-lock", 60_000) },
  benchStore: { kind: "read", call: (s) => s.benchStore("core") },
  checkPlayedAtConvention: { kind: "write", call: (s) => s.checkPlayedAtConvention() },
  claimLibraryScan: { kind: "write", call: (s) => s.claimLibraryScan("t1-holder", Date.now(), 60_000) },
  clearSpotifyTokens: { kind: "write", call: (s) => s.clearSpotifyTokens() },
  findTrackWithPlaylists: { kind: "marker", call: (s, t) => s.findTrackWithPlaylists(`${t}-only-song-1`, `${t}-only-artist`) },
  getAllTimePlays: { kind: "marker", call: (s) => s.getAllTimePlays(10) },
  getAllTimeStats: { kind: "read", call: (s) => s.getAllTimeStats() },
  getCleanBackupPref: { kind: "read", call: (s) => s.getCleanBackupPref() },
  getContextName: { kind: "read", call: (s) => s.getContextName("spotify:playlist:pl-1"), why: "A's name, B's negative cache" },
  getContextsFullCheckAt: { kind: "read", call: (s) => s.getContextsFullCheckAt() },
  // Lane 71767 (71738 row 5): marked stale first, so the read rebuilds the payload in its own database.
  getCurrentHomePayload: {
    kind: "write",
    call: async (s) => {
      await s.markHomePayloadStale();
      return s.getCurrentHomePayload();
    },
    why: "a write, not a marker: the seed's plays (T0, Oct 14) sit outside the payload's 14-day strip, as getHomePayload's marker check finds",
  },
  getDailyStats: { kind: "read", call: (s) => s.getDailyStats(0, 30) },
  getHealthMarks: { kind: "read", call: (s) => s.getHealthMarks() },
  getHistoryIndex: { kind: "marker", call: async (s) => s.getHistoryIndex(await s.getHistoryIndexVersion()) },
  getHistoryIndexVersion: { kind: "read", call: (s) => s.getHistoryIndexVersion() },
  // Lane 71483 (P3): on a seeded store with no seg_seq_through it seeds the segment rows first, its own database only.
  getHistoryManifest: { kind: "read", call: (s) => s.getHistoryManifest() },
  // Lane 71485 (P3): the month of the seeded plays, at the version the manifest names.
  getHistorySegment: {
    kind: "marker",
    call: async (s) => {
      const seg = PLAY_DAY.slice(0, 7);
      const row = (await s.getHistoryManifest()).segments.find(([x]) => x === seg);
      return s.getHistorySegment(seg, row ? row[1] : 0);
    },
  },
  getHomePayload: { kind: "marker", call: (s) => s.getHomePayload() },
  getLastSync: { kind: "read", call: (s) => s.getLastSync() },
  getLibraryIndex: { kind: "marker", call: async (s) => s.getLibraryIndex(await s.getLibraryIndexVersion()) },
  getLibraryIndexVersion: { kind: "read", call: (s) => s.getLibraryIndexVersion() },
  getLibrarySyncedAt: { kind: "read", call: (s) => s.getLibrarySyncedAt() },
  getFriendScanAt: { kind: "read", call: (s) => s.getFriendScanAt() },
  getLibraryTracks: { kind: "marker", call: (s) => s.getLibraryTracks() },
  getLikedFill: { kind: "read", call: (s) => s.getLikedFill() },
  getLikedSignals: { kind: "read", call: (s) => s.getLikedSignals() },
  getMeId: { kind: "marker", call: (s) => s.getMeId() },
  // Review of lane 72721, item 5: the playlist page's kept header (meta plhead:<id>); the seed has none.
  getPlaylistHeader: { kind: "read", call: (s) => s.getPlaylistHeader("pl-1") },
  getPlaylistSnapshot: { kind: "marker", call: (s) => s.getPlaylistSnapshot("pl-1") },
  // Lane 72734, item 2: Save queue's stray pairs (meta queue_strays); the seed has none.
  getQueueStrays: { kind: "read", call: (s) => s.getQueueStrays() },
  getPlaylistSnapshots: { kind: "marker", call: async (s) => [...(await s.getPlaylistSnapshots()).values()] },
  // Lane 72751: what a linked friend may see. The seed's list carries no snapshot, so all three read empty.
  getFriendVisiblePlaylists: { kind: "read", call: (s) => s.getFriendVisiblePlaylists() },
  getFriendVisiblePlaylistTracks: { kind: "read", call: (s) => s.getFriendVisiblePlaylistTracks("pl-1") },
  getFriendVisibleTracks: { kind: "read", call: (s) => s.getFriendVisibleTracks() },
  // Lane 72764. While marked, getPlaylistSnapshot answers null; vouching brings the snapshot back.
  getUnvouchedStamp: {
    kind: "marker",
    call: async (s, t) => ((await markPl1(s, t)) && (await s.getPlaylistSnapshot("pl-1")) === null ? `${t}-only-marked` : null),
  },
  vouchPlaylistTracks: {
    kind: "marker",
    call: async (s, t) => {
      await s.vouchPlaylistTracks("pl-1", `${t}-only-snap`, (await markPl1(s, t)) ?? "");
      return s.getPlaylistSnapshot("pl-1");
    },
  },
  getPlaylistTrackOrder: { kind: "marker", call: (s) => s.getPlaylistTrackOrder("pl-1") },
  getPlaylistTracks: { kind: "marker", call: (s) => s.getPlaylistTracks("pl-1") },
  getPlaysByDay: { kind: "marker", call: (s) => s.getPlaysByDay(PLAY_DAY, 0) },
  getSavedSyncedAt: { kind: "read", call: (s) => s.getSavedSyncedAt() },
  getSpotifyTokens: { kind: "marker", call: (s) => s.getSpotifyTokens() },
  getStoredPlaylist: { kind: "marker", call: (s) => s.getStoredPlaylist("pl-1") },
  getStoredPlaylists: { kind: "marker", call: (s) => s.getStoredPlaylists() },
  getUniqueSongCount: { kind: "read", call: (s) => s.getUniqueSongCount() },
  getUserTz: { kind: "read", call: (s) => s.getUserTz() },
  getUserTzOffset: { kind: "read", call: (s) => s.getUserTzOffset() },
  hasPlaysBeforeDay: { kind: "read", call: (s) => s.hasPlaysBeforeDay("2030-01-01", 0) },
  hasHomePayload: { kind: "read", call: (s) => s.hasHomePayload() },
  homePayloadCurrent: { kind: "read", call: (s) => s.homePayloadCurrent() },
  ledgerSyncCall: { kind: "read", call: (s) => s.ledgerSyncCall("t1", 1), why: "writes the telemetry store only" },
  markHomePayloadStale: { kind: "write", call: (s) => s.markHomePayloadStale() },
  maybeRecomputeAllTimeStats: {
    kind: "read",
    call: (s) => s.maybeRecomputeAllTimeStats(),
    why: "the seed leaves no alltime_dirty (lane 71482; it was the 10-minute gate)",
  },
  playedTracksInContext: { kind: "marker", call: (s) => s.playedTracksInContext("spotify:playlist:pl-1") },
  readHistorySegment: { kind: "marker", call: (s) => s.readHistorySegment(PLAY_DAY.slice(0, 7)) },
  readProbe: { kind: "read", call: (s) => s.readProbe() },
  readSavedRows: { kind: "read", call: (s) => s.readSavedRows() },
  rebuildHomePayload: { kind: "write", call: (s) => s.rebuildHomePayload() },
  // Lane 71482: no alltime_at stamp any more, so over the seed's own totals it rewrites the same value.
  recomputeAllTimeStats: { kind: "read", call: (s) => s.recomputeAllTimeStats(), why: "rewrites the value the seed wrote" },
  recomputeUniqueSongCount: { kind: "read", call: (s) => s.recomputeUniqueSongCount(), why: "rewrites the value the seed wrote" },
  recordContexts: { kind: "write", call: (s, t) => s.recordContexts([{ uri: "spotify:album:x", name: `${t}-only-album-ctx`, type: "album" }]) },
  recordPlays: { kind: "write", call: (s, t) => s.recordPlays([playOf(t, 5, 10)]) },
  refreshAfterDurationArrivals: { kind: "write", call: (s) => s.refreshAfterDurationArrivals() },
  releaseLibraryScan: { kind: "read", call: (s) => s.releaseLibraryScan("not-held"), why: "a lease nobody holds" },
  releaseLock: { kind: "read", call: (s) => s.releaseLock("not-held", "nobody"), why: "a lock nobody holds" },
  renewLibraryScan: { kind: "read", call: (s) => s.renewLibraryScan("not-held", Date.now()), why: "a lease nobody holds" },
  removeCachedPlaylistTrack: { kind: "write", call: (s) => s.removeCachedPlaylistTrack("pl-1", "spotify:track:t1") },
  searchHistory: { kind: "marker", call: (s) => s.searchHistory("") },
  setContextsFullCheckAt: { kind: "write", call: (s) => s.setContextsFullCheckAt() },
  setHealthMark: { kind: "write", call: (s) => s.setHealthMark("quota_pace", "1") },

  setLibrarySyncedAt: { kind: "write", call: (s) => s.setLibrarySyncedAt() },
  setLibraryListedAt: { kind: "write", call: (s) => s.setLibraryListedAt("2026-12-23T00:00:00.000Z") },
  setQueueStrays: { kind: "write", call: (s, t) => s.setQueueStrays([`spotify:track:${t}-only-stray`]) },
  setSpotifyTokens: { kind: "write", call: (s, t) => s.setSpotifyTokens({ accessToken: `${t}-only-at2`, refreshToken: `${t}-only-rt2`, expiresAt: 1 }) },
  setUserTz: { kind: "write", call: (s) => s.setUserTz("America/Chicago") },
  setUserTzOffset: { kind: "write", call: (s) => s.setUserTzOffset(-300) },
  storePlaylists: { kind: "write", call: (s, t) => s.storePlaylists([playlistOf(t, "pl-2")], `${t}-only-me`) },
  storePlaylistHeader: {
    kind: "write",
    call: (s, t) => s.storePlaylistHeader("pl-1", { name: `${t}-only-head`, ownerId: null, image: null, trackCount: 1 }),
  },
  storePlaylistTracks: { kind: "write", call: (s, t) => s.storePlaylistTracks("pl-1", [trackOf(t, 6)], `${t}-only-snap2`) },
  storeLikedFillPage: {
    kind: "write",
    call: (s, t) => s.storeLikedFillPage([trackOf(t, 9)], [], { offset: 1, lo: null, tie: [], total: 2, top: null }, false),
  },
  storeSavedDiff: { kind: "write", call: (s, t) => s.storeSavedDiff([trackOf(t, 8)], [], 2, null) },
  storeSavedTracks: { kind: "write", call: (s, t) => s.storeSavedTracks([trackOf(t, 7)]) },
  unresolvedContextUris: { kind: "read", call: (s) => s.unresolvedContextUris() },
  unseenContexts: { kind: "read", call: (s) => s.unseenContexts([{ uri: "spotify:playlist:pl-1", type: "playlist" }]) },
  upsertStoredPlaylist: { kind: "write", call: (s, t) => s.upsertStoredPlaylist(playlistOf(t, "pl-3")) },
  writeProbe: {
    kind: "write",
    call: (s) => s.writeProbe({ v: 1, track: "t1", progressMs: 0, at: 1, stoppedAt: null, changes: 1, tail: false, retryAt: null }),
  },
};

const BOUND = new Set(["uid", "dbName", "storeEpoch"]);
let n = 0;

beforeAll(() => {
  useUserFiles();
});

/** A fresh pair of seeded databases, one per user, each named by its user's users row and
 *  reached through that user's identity read. */
async function pair(): Promise<{ a: UserStore; b: UserStore; aDb: string; bDb: string }> {
  n++;
  const aDb = `u1-${n}`;
  const bDb = `u2-${n}`;
  await nameDb(A, aDb);
  await nameDb(B, bDb);
  const a = await signedIn(A);
  const b = await signedIn(B);
  expect([a.dbName, b.dbName]).toEqual([aDb, bDb]);
  await seedUser(a, "A");
  await seedUser(b, "B");
  return { a, b, aDb, bDb };
}

describe("T1: every UserStore method touches only its own user's database", () => {
  it("has a fixture for every method and none for a method that is gone", () => {
    const methods = Object.keys(forUserAt(A, "census")).filter((k) => !BOUND.has(k)).sort();
    expect(methods).toEqual(Object.keys(FIXTURES).sort());
  });

  for (const [name, fx] of Object.entries(FIXTURES)) {
    for (const actor of [A, B]) {
      const me = tagOf(actor);
      const other: Tag = me === "A" ? "B" : "A";
      it(`${name} as ${me}`, async () => {
        const { a, b, aDb, bDb } = await pair();
        const [mine, mineDb, theirsDb] = actor === A ? [a, aDb, bDb] : [b, bDb, aDb];
        const theirsBefore = await dumpDb(theirsDb);
        const mineBefore = await dumpDb(mineDb);
        const appBefore = await dumpDb("app");
        const out = JSON.stringify((await fx.call(mine, me)) ?? null);
        expect(await dumpDb(theirsDb), `${name} as ${me} changed ${other}'s database`).toBe(theirsBefore);
        expect(await dumpDb("app"), `${name} as ${me} changed the app database`).toBe(appBefore);
        expect(out.includes(`${other}-only`), `${name} as ${me} returned ${other}'s data: ${out.slice(0, 200)}`).toBe(false);
        if (fx.kind === "write") {
          expect(await dumpDb(mineDb), `${name} as ${me} wrote nothing of its own (positive control)`).not.toBe(mineBefore);
        }
        if (fx.kind === "marker") {
          expect(out.includes(`${me}-only`), `${name} as ${me} returned none of its own data (positive control)`).toBe(true);
        }
        // 70410: every case provisions and seeds two databases on disk (pair()); the file's first pays the cold open.
        // 71433-2: 120 s, since "acquireLock as A" took 54.6 s of 60 s in a 4-worker full run.
      }, 120_000);
    }
  }
});
