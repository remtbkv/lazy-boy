// Lane 70414 (hand mutants over db.ts's Spotify tokens section and metaStmt).
//
// 1. setSpotifyTokens with a refresh token (db.ts): "a compare-and-set that lands only while the row still
//    holds the refresh token the refresh started from, so a logout's delete in between stays deleted and
//    a new grant is kept (70117-2)". lane8599 pins the delete half on the real store; the "new grant is
//    kept" half was pinned only against in-memory stand-ins (lane70184, lane70268, lane70273, lane70277),
//    so dropping the WHERE's refresh-token test passed every test. On the real store that drop puts a
//    used refresh token back over a newer grant (70165-1's race: the migration's late write after B
//    migrated and rotated), and the next refresh's invalid_grant clears the row, a forced sign-out.
// 2. metaStmt's upsert: storeSavedTracks writes the Liked Songs signals (liked_total, liked_top_added_at,
//    saved_synced_at) through it, and sync/library.ts skips the full Liked Songs page-through while they
//    match Spotify's and the last full sync is under a day old. A second sync must move them.
//
// Real store (tests/setup.ts's throwaway file), no Spotify. TokenStore is not used (lane 70408's scope).
import { beforeEach, describe, expect, it } from "vitest";
import { resetStore, track } from "./adversarial/helpers";
import { ownerStore } from "./owner-store";

beforeEach(async () => {
  await resetStore();
});

describe("the refresh's token write is a compare-and-set on the refresh token it started from", () => {
  it("a row that moved to another grant meanwhile is kept, not overwritten", async () => {
    const store = ownerStore();
    // The refresh read rt-OLD; meanwhile a sign-in (or B's migration and rotation) wrote rt-R.
    await store.setSpotifyTokens({ accessToken: "at-R", refreshToken: "rt-R", expiresAt: 2_000_000_100 });
    await store.setSpotifyTokens({ accessToken: "at-late", refreshToken: "rt-NEW", expiresAt: 2_000_000_000 }, "rt-OLD");
    expect((await store.getSpotifyTokens())?.refreshToken, "a stale refresh overwrote the newer grant").toBe("rt-R");
  });

  it("control: the row still holding the refresh token it started from takes the write", async () => {
    const store = ownerStore();
    await store.setSpotifyTokens({ accessToken: "at-1", refreshToken: "rt-1", expiresAt: 2_000_000_000 });
    await store.setSpotifyTokens({ accessToken: "at-2", refreshToken: "rt-2", expiresAt: 2_000_000_100 }, "rt-1");
    expect(await store.getSpotifyTokens()).toEqual({ accessToken: "at-2", refreshToken: "rt-2", expiresAt: 2_000_000_100 });
  });
});

describe("the Liked Songs signals move on every saved-tracks write (metaStmt upserts)", () => {
  it("a second sync's count, newest added_at and stamp replace the first's", async () => {
    const store = ownerStore();
    await store.storeSavedTracks([track("a", { addedAt: "2026-12-01T00:00:00.000Z" })]);
    expect(await store.getLikedSignals()).toEqual({ total: 1, topAddedAt: "2026-12-01T00:00:00.000Z" });
    const first = await store.getSavedSyncedAt();
    await new Promise((r) => setTimeout(r, 5));
    await store.storeSavedTracks([
      track("b", { addedAt: "2026-12-10T00:00:00.000Z" }),
      track("a", { addedAt: "2026-12-01T00:00:00.000Z" }),
    ]);
    expect(await store.getLikedSignals()).toEqual({ total: 2, topAddedAt: "2026-12-10T00:00:00.000Z" });
    const second = await store.getSavedSyncedAt();
    expect(second && first && Date.parse(second) > Date.parse(first), `stamp ${first} -> ${second}`).toBe(true);
  });
});
