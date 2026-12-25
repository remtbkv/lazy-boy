// docs/FRIENDS.md §2, §4: the cross-user path fails closed. Three synthetic users (A, B, C) in their
// own database files, made by production code; links made through app-db's own statements. Every
// refusal is checked two ways: the answer is the fixed sentence, and the friend's database was never
// opened (forUserAt, spied) and their token never read.
import { createClient } from "@libsql/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const spies = vi.hoisted(() => ({ opened: [] as string[], tokenReads: [] as string[], afterRead: null as null | (() => Promise<void>) }));
vi.mock("@/lib/db", async (orig) => {
  const real = await orig<typeof import("@/lib/db")>();
  return {
    ...real,
    forUserAt: (uid: Parameters<typeof real.forUserAt>[0], db: string) => {
      spies.opened.push(uid);
      const store = real.forUserAt(uid, db);
      const hook = spies.afterRead;
      if (!hook) return store;
      // Runs `hook` after each read of the opened store: something happening during the reads.
      const after =
        <A extends unknown[], R>(fn: (...a: A) => Promise<R>) =>
        async (...a: A): Promise<R> => {
          const out = await fn(...a);
          await hook();
          return out;
        };
      return {
        ...store,
        getFriendVisiblePlaylists: after(store.getFriendVisiblePlaylists),
        getFriendVisibleTracks: after(store.getFriendVisibleTracks),
        getFriendVisiblePlaylistTracks: after(store.getFriendVisiblePlaylistTracks),
      };
    },
  };
});
vi.mock("@/lib/auth", () => ({
  freshStoredAccessToken: async (uid: string) => {
    spies.tokenReads.push(uid);
    return null;
  },
}));

import {
  acceptFriend,
  EMPTY_FRIENDS_VIEW,
  FRIEND_ACCEPT_TRIES,
  FRIEND_READS_PER_DAY,
  FRIEND_STALE_RECHECK_MS,
  linkedFriend,
  linkedFriends,
  readFriendsView,
  redeemFriendCode,
  removeFriend,
  setFriendCode,
  FRIEND_CAP,
} from "@/lib/app-db";
import { BACKUP_PREFIX } from "@/lib/clean/names";
import { forUserAt } from "@/lib/db";
import { compareWithFriend, friendDiffUris, friendPlaylists, FRIEND_SCAN_MAX_AGE_MS, NOT_LINKED, playlistHandle, queueForFriend, READS_SPENT } from "@/lib/friends/cross";
import { readFileSync } from "node:fs";
import { DeadlineError, SpotifyError } from "@/lib/spotify";
import { syncLibrary } from "@/lib/sync/library";
import { mintUid, type Uid } from "@/lib/identity";
import type { Track } from "@/lib/spotify/types";
import { A, B, nameDb, useUserFiles } from "./user-dbs";

const C: Uid = mintUid("cccccccccccc");
const NOW = Date.now();
const DB = (u: Uid) => `lb-u-${u}`;
const tr = (id: string, title: string, artist: string): Track => ({ id, title, artist, uri: `spotify:track:${id}`, album: "al", albumImage: null });

const SHARED = tr("s1", "Shared Song", "Both");
// The seed stands for a scan that read each playlist's snapshot again after its tracks (lane 72737).
const CONFIRMED = { confirmed: true };
async function seed(uid: Uid, tag: string): Promise<void> {
  const s = forUserAt(uid, DB(uid));
  const me = `me-${tag}`;
  await s.storePlaylists(
    [
      { id: `${tag}-own`, snapshot: `${tag}-own-v1`, name: `${tag} own mix`, ownerId: me, image: null, trackCount: 2, isPublic: true, collaborative: false },
      // Public and collaborative: Spotify says it cannot be, but a friend never sees one anyway.
      { id: `${tag}-collab`, snapshot: `${tag}-collab-v1`, name: `${tag} COLLAB-NAME`, ownerId: me, image: null, trackCount: 1, isPublic: true, collaborative: true },
      { id: `${tag}-backup`, snapshot: `${tag}-backup-v1`, name: `${BACKUP_PREFIX}${tag} BACKUP-NAME`, ownerId: me, image: null, trackCount: 1, isPublic: true, collaborative: false },
      { id: `${tag}-private`, snapshot: `${tag}-private-v1`, name: `${tag} PRIVATE-NAME`, ownerId: me, image: null, trackCount: 1, isPublic: false },
      { id: `${tag}-unknown`, snapshot: `${tag}-unknown-v1`, name: `${tag} UNKNOWN-NAME`, ownerId: me, image: null, trackCount: 1, isPublic: null },
      { id: `${tag}-followed`, snapshot: `${tag}-followed-v1`, name: `${tag} followed`, ownerId: "someone-else", image: null, trackCount: 1, isPublic: true },
    ],
    me,
  );
  await s.storePlaylistTracks(`${tag}-own`, [SHARED, tr(`${tag}1`, `${tag} only one`, tag)], `${tag}-own-v1`, CONFIRMED);
  await s.storePlaylistTracks(`${tag}-collab`, [tr(`${tag}c`, `${tag} COLLAB-SECRET`, tag)], `${tag}-collab-v1`, CONFIRMED);
  await s.storePlaylistTracks(`${tag}-backup`, [tr(`${tag}k`, `${tag} BACKUP-SECRET`, tag)], `${tag}-backup-v1`, CONFIRMED);
  await s.storePlaylistTracks(`${tag}-private`, [tr(`${tag}p`, `${tag} PRIVATE-SECRET`, tag)], `${tag}-private-v1`, CONFIRMED);
  await s.storePlaylistTracks(`${tag}-unknown`, [tr(`${tag}u`, `${tag} UNKNOWN-SECRET`, tag)], `${tag}-unknown-v1`, CONFIRMED);
  await s.storePlaylistTracks(`${tag}-followed`, [tr(`${tag}f`, `${tag} FOLLOWED-SECRET`, tag)], `${tag}-followed-v1`, CONFIRMED);
  await s.storeSavedTracks([tr(`${tag}2`, `${tag} LIKED-SECRET`, tag)]);
  await s.setLibrarySyncedAt(); // a scan that reached the end
}
/** Nothing of B's but its public owned playlist: no private, unknown or followed playlist, no Liked. */
const NOT_SHARED = ["BACKUP-SECRET", "BACKUP-NAME", "B-backup", "COLLAB-SECRET", "COLLAB-NAME", "B-collab", "PRIVATE-SECRET", "PRIVATE-NAME", "UNKNOWN-SECRET", "UNKNOWN-NAME", "FOLLOWED-SECRET", "LIKED-SECRET", "B-private", "B-unknown", "spotify:track:B2", "spotify:track:Bp"];
const expectOnlyPublic = (answer: unknown) => {
  const j = JSON.stringify(answer);
  for (const x of NOT_SHARED) expect(j, x).not.toContain(x.startsWith("spotify") || x.startsWith("B-") ? x : `B ${x}`);
};

const app = () => createClient({ url: process.env.APP_DATABASE_URL as string });
async function sql(q: string, args: Record<string, string | number> = {}) {
  const c = app();
  try {
    return (await c.execute({ sql: q, args })).rows;
  } finally {
    c.close();
  }
}

let n = 0;
/** `asker` redeems `maker`'s code: a pending row. */
async function request(maker: Uid, asker: Uid): Promise<void> {
  const hash = `hash-${++n}`;
  expect(await setFriendCode(maker, hash, `name-of-${maker.slice(0, 1)}`, NOW + 3_600_000, NOW)).toBe(true);
  expect(await redeemFriendCode(asker, hash, `name-of-${asker.slice(0, 1)}`, "4071", NOW)).toMatchObject({ ok: true, other: maker });
}
async function link(maker: Uid, asker: Uid): Promise<void> {
  await request(maker, asker);
  expect(await acceptFriend(maker, asker, "4071", NOW)).toBe("linked");
}

/** Every cross-user function, run as `me` against `other`, refuses and never opens `other`. */
async function expectClosed(me: Uid, other: unknown): Promise<void> {
  spies.opened.length = 0;
  spies.tokenReads.length = 0;
  expect(await linkedFriend(me, other)).toBeNull();
  expect(await compareWithFriend(me, other, { kind: "library" })).toEqual({ ok: false, error: NOT_LINKED });
  expect(await compareWithFriend(me, other, { kind: "playlists", mine: `${tagOf(me)}-own`, theirs: "B-own" })).toEqual({ ok: false, error: NOT_LINKED });
  expect(await friendPlaylists(me, other)).toEqual({ ok: false, error: NOT_LINKED });
  expect(await friendDiffUris(me, other, { kind: "library" }, "onlyTheirs")).toEqual({ ok: false, error: NOT_LINKED });
  expect(await queueForFriend(me, other, { uri: SHARED.uri, title: SHARED.title, artist: SHARED.artist })).toEqual({ ok: false, error: NOT_LINKED });
  expect(spies.opened).toEqual([]);
  expect(spies.tokenReads).toEqual([]);
  expect(await sql("SELECT count(*) AS n FROM friend_queue")).toEqual([expect.objectContaining({ n: 0 })]);
}
const tagOf = (u: Uid) => (u === A ? "A" : u === B ? "B" : "C");

beforeEach(async () => {
  useUserFiles();
  vi.stubEnv("SIGNUPS", "invite");
  vi.stubEnv("FRIENDS_LINKING", "on");
  vi.stubEnv("AUTH_SECRET", "friends-cross-test-secret-0123456789");
  spies.afterRead = null;
  for (const u of [A, B, C]) await nameDb(u, DB(u));
  for (const u of [A, B, C]) await seed(u, tagOf(u));
  spies.opened.length = 0;
  spies.tokenReads.length = 0;
});
afterEach(() => {
  vi.unstubAllEnvs();
});

describe("the cross-user path fails closed (FRIENDS.md §4)", () => {
  it("no link", async () => {
    await expectClosed(A, B);
    await expectClosed(B, A);
  });

  it("a pending link, from either side", async () => {
    await request(B, A);
    await expectClosed(A, B);
    await expectClosed(B, A);
  });

  it("a declined request and an unlinked pair", async () => {
    await request(B, A);
    expect(await removeFriend(B, A)).toBe(true);
    await expectClosed(A, B);
    await link(B, A);
    expect(await removeFriend(A, B)).toBe(true);
    await expectClosed(A, B);
    await expectClosed(B, A);
  });

  it("a link with a third user opens nothing between the other two", async () => {
    await link(C, A);
    await link(C, B);
    await expectClosed(A, B);
    await expectClosed(B, A);
  });

  it.each(["disabled", "needs_reconnect", "revoked", "deleting", "deleted"])("a linked friend whose status is %s, and a reader whose status is", async (status) => {
    await link(B, A);
    await sql("UPDATE users SET status = :s WHERE uid = :u", { s: status, u: B });
    await expectClosed(A, B);
    await sql("UPDATE users SET status = 'active' WHERE uid = :u", { u: B });
    await sql("UPDATE users SET status = :s WHERE uid = :u", { s: status, u: A });
    await expectClosed(A, B);
  });

  it("a removed friend (no users row)", async () => {
    await link(B, A);
    await sql("DELETE FROM users WHERE uid = :u", { u: B });
    await expectClosed(A, B);
  });

  it("SIGNUPS=owner, a malformed uid, the same uid, a non-string", async () => {
    await link(B, A);
    vi.stubEnv("SIGNUPS", "owner");
    await expectClosed(A, B);
    expect(await linkedFriends(A)).toEqual([]);
    vi.stubEnv("SIGNUPS", "invite");
    for (const bad of ["x", "BBBBBBBBBBBB", `${B} `, A, 42, null, { uid: B }]) await expectClosed(A, bad);
  });
});

describe("a linked pair (the positive control)", () => {
  beforeEach(async () => {
    await link(B, A);
  });

  it("compares libraries: the friend's side is only their public owned playlists; mine is my whole library", async () => {
    const r = await compareWithFriend(A, B, { kind: "library" });
    if (!r.ok) throw new Error(r.error);
    expect(r.name).toBe("name-of-b");
    expect(r.shared.songs.map((s) => s.title)).toEqual(["Shared Song"]);
    expect(r.onlyTheirs.songs.map((s) => s.title)).toEqual(["B only one"]);
    expect(r.onlyTheirs.count).toBe(1);
    expectOnlyPublic(r);
    // My side is my own data in full: my Liked Songs and my private and unknown playlists.
    expect(r.onlyMine.songs.map((s) => s.title).sort()).toEqual(["A COLLAB-SECRET", "A LIKED-SECRET", "A PRIVATE-SECRET", "A UNKNOWN-SECRET", "A only one"]);
    expect(spies.opened).toEqual([B]);
    // The friend sees that A compared.
    const seen = await readFriendsView(B, NOW);
    expect(seen.links[0]).toMatchObject({ other: A, state: "linked", theyReadAt: expect.any(Number) });
  });

  it("lists only their owned playlists, by handle, never their Spotify ids, and stamps the read", async () => {
    expect((await readFriendsView(B, NOW)).links[0].theyReadAt).toBeNull();
    const p = await friendPlaylists(A, B);
    if (!p.ok) throw new Error(p.error);
    expect(p).toMatchObject({ theirs: [{ name: "B own mix", trackCount: 2 }], mine: [{ id: "A-own" }, { id: "A-collab" }, { id: "A-backup" }, { id: "A-private" }, { id: "A-unknown" }] });
    expect(p.theirs).toHaveLength(1);
    expectOnlyPublic(p);
    expect(JSON.stringify(p.theirs)).not.toContain("B-own");
    expect(JSON.stringify(p.theirs)).not.toContain("B-followed");
    const handle = p.theirs[0].id;
    expect(handle).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect((await readFriendsView(B, NOW)).links[0].theyReadAt).toEqual(expect.any(Number));
    // The handle maps back; a raw id, a followed playlist's id, or another reader's handle does not.
    const d = await compareWithFriend(A, B, { kind: "playlists", mine: "A-own", theirs: handle });
    expect(d).toMatchObject({ ok: true, shared: { count: 1 }, onlyTheirs: { count: 1 }, onlyMine: { count: 1 } });
    const gone = { ok: false, error: "That playlist isn't available." };
    expect(await compareWithFriend(A, B, { kind: "playlists", mine: "A-own", theirs: "B-own" })).toEqual(gone);
    expect(await compareWithFriend(A, B, { kind: "playlists", mine: "A-own", theirs: "B-followed" })).toEqual(gone);
    // A private or unknown playlist's handle, made the way friendPlaylists would, is refused too.
    for (const id of ["B-private", "B-unknown", "B-followed", "B-collab"]) {
      expect(await compareWithFriend(A, B, { kind: "playlists", mine: "A-own", theirs: playlistHandle(A, B, id)! })).toEqual(gone);
    }
    // My own private playlist is mine to compare.
    expect(await compareWithFriend(A, B, { kind: "playlists", mine: "A-private", theirs: handle })).toMatchObject({ ok: true });
    await link(B, C);
    const c = await friendPlaylists(C, B);
    if (!c.ok) throw new Error(c.error);
    expect(c.theirs[0].id).not.toBe(handle);
    expect(await compareWithFriend(C, B, { kind: "playlists", mine: "C-own", theirs: handle })).toEqual(gone);
    expect(await compareWithFriend(A, B, { kind: "playlists", mine: "A-followed", theirs: handle })).toEqual({
      ok: false,
      error: "Pick one of your own playlists.",
    });
  });

  it("an unlink during the friend's reads drops the answer (compare, playlists, save)", async () => {
    spies.afterRead = async () => {
      await removeFriend(B, A);
    };
    expect(await compareWithFriend(A, B, { kind: "library" })).toEqual({ ok: false, error: NOT_LINKED });
    await link(B, A);
    expect(await friendPlaylists(A, B)).toEqual({ ok: false, error: NOT_LINKED });
    await link(B, A);
    expect(await friendDiffUris(A, B, { kind: "library" }, "onlyTheirs")).toEqual({ ok: false, error: NOT_LINKED });
  });

  it("a failed read of the friend's side names their playlists, not their library", async () => {
    spies.afterRead = async () => {
      throw new Error("store down");
    };
    const failed = { ok: false, error: "Couldn't read your friend's playlists. Try again in a moment." };
    expect(await friendPlaylists(A, B)).toEqual(failed);
    expect(await compareWithFriend(A, B, { kind: "library" })).toEqual(failed);
  });

  it(`at most ${FRIEND_READS_PER_DAY} reads of one friend a day, from all their friends together`, async () => {
    await link(B, C);
    await sql("INSERT INTO friend_reads (uid, day, n) VALUES (:u, :d, :n)", { u: B, d: new Date().toISOString().slice(0, 10), n: FRIEND_READS_PER_DAY - 2 });
    expect(await compareWithFriend(A, B, { kind: "library" })).toMatchObject({ ok: true });
    expect(await friendPlaylists(C, B)).toMatchObject({ ok: true });
    spies.opened.length = 0;
    expect(await compareWithFriend(A, B, { kind: "library" })).toEqual({ ok: false, error: READS_SPENT });
    expect(await friendPlaylists(C, B)).toEqual({ ok: false, error: READS_SPENT });
    // A spent cap is refused from the app database, before B's store is opened (lane 72716).
    expect(spies.opened).toEqual([]);
    // Another friend's allowance is separate, and yesterday's count does not carry over.
    expect(await compareWithFriend(B, A, { kind: "library" })).toMatchObject({ ok: true });
    await sql("UPDATE friend_reads SET day = '2000-01-01' WHERE uid = :u", { u: B });
    expect(await compareWithFriend(A, B, { kind: "library" })).toMatchObject({ ok: true });
    expect(await sql("SELECT n FROM friend_reads WHERE uid = :u", { u: B })).toEqual([expect.objectContaining({ n: 1 })]);
  });

  it("a refused read of a stale friend opens their store at most once per recheck, and spends none of the 40 (lane 72716)", async () => {
    const later = Date.now() + FRIEND_SCAN_MAX_AGE_MS + 60_000;
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(later);
    try {
      await link(B, C);
      const stale = (name: string) => ({ ok: false, error: `${name}'s playlists aren't available right now.` });
      for (let i = 0; i < 20; i++) {
        expect(await compareWithFriend(A, B, { kind: "library" })).toEqual(stale("name-of-b"));
        expect(await friendPlaylists(C, B)).toEqual(stale("name-of-b"));
      }
      expect(spies.opened).toEqual([B]);
      vi.setSystemTime(later + FRIEND_STALE_RECHECK_MS + 1_000);
      expect(await friendPlaylists(A, B)).toEqual(stale("name-of-b"));
      expect(spies.opened).toEqual([B, B]);
      // Forty refusals and more, and none of them counted: once B scans, all 40 reads are there.
      expect(await sql("SELECT n FROM friend_reads WHERE uid = :u", { u: B })).toEqual([expect.objectContaining({ n: 0 })]);
      await forUserAt(B, DB(B)).setLibrarySyncedAt();
      vi.setSystemTime(later + 2 * FRIEND_STALE_RECHECK_MS + 2_000);
      for (let i = 0; i < FRIEND_READS_PER_DAY; i++) expect(await friendPlaylists(i % 2 ? A : C, B)).toMatchObject({ ok: true });
      spies.opened.length = 0;
      expect(await friendPlaylists(A, B)).toEqual({ ok: false, error: READS_SPENT });
      expect(spies.opened).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("the save recomputes the uris server-side, from their public playlists only", async () => {
    const r = await friendDiffUris(A, B, { kind: "library" }, "onlyTheirs");
    expect(r).toEqual({ ok: true, name: "name-of-b", uris: ["spotify:track:B1"], total: 1 });
    const both = await friendDiffUris(A, B, { kind: "library" }, "shared");
    expect(both).toMatchObject({ ok: true, uris: ["spotify:track:s1"] });
  });

  it(`nothing of theirs is served once their last playlist scan is older than ${FRIEND_SCAN_MAX_AGE_MS / 3_600_000} hours`, async () => {
    const p = await friendPlaylists(A, B);
    if (!p.ok) throw new Error(p.error);
    // Six hours and a minute on: B's last finished scan (seed's stamp) is past the bound.
    const later = Date.now() + FRIEND_SCAN_MAX_AGE_MS + 60_000;
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(later);
    try {
      const stale = { ok: false, error: "name-of-b's playlists aren't available right now." };
      spies.opened.length = 0;
      expect(await friendPlaylists(A, B)).toEqual(stale);
      expect(await compareWithFriend(A, B, { kind: "library" })).toEqual(stale);
      expect(await compareWithFriend(A, B, { kind: "playlists", mine: "A-own", theirs: p.theirs[0].id })).toEqual(stale);
      expect(await friendDiffUris(A, B, { kind: "library" }, "onlyTheirs")).toEqual(stale);
      // The refusals spent none of B's daily reads: only the first answer counted. Six hours on can
      // be the next UTC day (a run after 18:00 UTC), where the stale stamp starts the count at 0.
      const utcDay = (t: number) => new Date(t).toISOString().slice(0, 10);
      const firstCount = utcDay(later) === utcDay(later - FRIEND_SCAN_MAX_AGE_MS - 60_000) ? 1 : 0;
      expect(await sql("SELECT sum(n) AS n FROM friend_reads WHERE uid = :u", { u: B })).toEqual([expect.objectContaining({ n: firstCount })]);
      // Only the first refusal opened B's store; the rest were refused from its stale stamp (lane 72716).
      expect(spies.opened).toEqual([B]);
      // A scan of B's library that reaches the end, at that time, serves again once the recheck is due.
      await forUserAt(B, DB(B)).setLibrarySyncedAt();
      vi.setSystemTime(later + FRIEND_STALE_RECHECK_MS + 1_000);
      expect(await friendPlaylists(A, B)).toMatchObject({ ok: true });
    } finally {
      vi.useRealTimers();
    }
  });

  it("a scan stopped by a 429 refreshes nothing; one cut short at its deadline serves again, for 6 hours from its list read (lane 72716)", async () => {
    const b = forUserAt(B, DB(B));
    const listed = (await b.getStoredPlaylists()).map((p) => ({ ...p, public: p.isPublic, snapshot: "moved" }));
    const scan = (read: () => Promise<Track[]>) =>
      syncLibrary(
        {
          me: async () => ({ id: "me-B" }),
          myPlaylistsAll: async () => listed,
          savedTracksHead: async () => ({ total: 0, topAddedAt: null }),
          savedTracksPage: async () => ({ tracks: [], total: 0, topAddedAt: null, next: null }),
          playlistTracks: read,
        } as unknown as Parameters<typeof syncLibrary>[0],
        b,
        undefined,
        { meId: "me-B" },
      );
    vi.useFakeTimers({ toFake: ["Date"] });
    const later = Date.now() + FRIEND_SCAN_MAX_AGE_MS + 60_000;
    vi.setSystemTime(later);
    try {
      const stale = { ok: false, error: "name-of-b's playlists aren't available right now." };
      const synced = await b.getLibrarySyncedAt();
      // A scan that threw (a 429 after the list was stored) counts for nothing.
      await expect(
        scan(async () => {
          throw new SpotifyError(429, '{"error":{"status":429,"message":"API rate limit exceeded"}}');
        }),
      ).rejects.toThrow();
      expect(await friendPlaylists(A, B)).toEqual(stale);
      expect(await compareWithFriend(A, B, { kind: "library" })).toEqual(stale);
      // A scan cut at its deadline (a playlist too long for one tick) stored the list, public flags
      // included: it serves, without stamping the scan complete.
      const cutAt = later + FRIEND_STALE_RECHECK_MS + 1_000; // past the stale recheck (item 2)
      vi.setSystemTime(cutAt);
      expect(
        await scan(async () => {
          throw new DeadlineError("playlist tracks");
        }),
      ).toBe(false);
      expect(await b.getLibrarySyncedAt()).toBe(synced);
      expect(await friendPlaylists(A, B)).toMatchObject({ ok: true });
      expect(await compareWithFriend(A, B, { kind: "library" })).toMatchObject({ ok: true });
      // The bound counts from that scan's list read: six hours and a minute on, nothing is served.
      vi.setSystemTime(cutAt + FRIEND_SCAN_MAX_AGE_MS + 60_000);
      expect(await friendPlaylists(A, B)).toEqual(stale);
      vi.setSystemTime(cutAt + FRIEND_SCAN_MAX_AGE_MS + 60_000 + FRIEND_STALE_RECHECK_MS + 1_000);
      expect(await scan(async () => [SHARED])).toBe(true);
      expect(await friendPlaylists(A, B)).toMatchObject({ ok: true });
    } finally {
      vi.useRealTimers();
    }
  });

  it("a playlist made private since is gone from every answer, and its handle is refused", async () => {
    const p = await friendPlaylists(A, B);
    if (!p.ok) throw new Error(p.error);
    const handle = p.theirs[0].id;
    const b = forUserAt(B, DB(B));
    const all = await b.getStoredPlaylists();
    await b.storePlaylists(all.map((x) => (x.id === "B-own" ? { ...x, isPublic: false } : x)), "me-B");
    expect((await b.getStoredPlaylists()).find((x) => x.id === "B-own")?.isPublic).toBe(false);
    expect(await friendPlaylists(A, B)).toMatchObject({ ok: true, theirs: [] });
    expect(await compareWithFriend(A, B, { kind: "playlists", mine: "A-own", theirs: handle })).toEqual({
      ok: false,
      error: "That playlist isn't available.",
    });
    const lib = await compareWithFriend(A, B, { kind: "library" });
    expect(lib).toMatchObject({ ok: true, onlyTheirs: { count: 0 }, shared: { count: 0 } });
    expect(JSON.stringify(lib)).not.toContain("B only one");
    expect(await friendDiffUris(A, B, { kind: "library" }, "onlyTheirs")).toMatchObject({ ok: true, uris: [], total: 0 });
  });

  // Lane 72730 (review of 72716, the blocker): the public flag comes from the newest list read, the
  // songs from the last tracks read. B removes a song from a private playlist, then makes the
  // playlist public; the scan that lists it public is cut before it re-reads the songs. The stored
  // songs are the private era's and must never reach a friend.
  it("a playlist made public is served only from songs read at the snapshot the list reports, never its private era's (lane 72730)", async () => {
    const b = forUserAt(B, DB(B));
    const stored = await b.getStoredPlaylists();
    const listedAs = (privateSnap: string) =>
      stored.map((p) =>
        p.id === "B-private" ? { ...p, public: true, collaborative: false, snapshot: privateSnap } : { ...p, public: p.isPublic, snapshot: `${p.id}-v1` },
      );
    const scan = (privateSnap: string, read: (id: string) => Promise<Track[]>) =>
      syncLibrary(
        {
          me: async () => ({ id: "me-B" }),
          myPlaylistsAll: async () => listedAs(privateSnap),
          savedTracksHead: async () => ({ total: 0, topAddedAt: null }),
          savedTracksPage: async () => ({ tracks: [], total: 0, topAddedAt: null, next: null }),
          playlistTracks: read,
          playlistSnapshot: async (id: string) => listedAs(privateSnap).find((p) => p.id === id)?.snapshot ?? null,
        } as unknown as Parameters<typeof syncLibrary>[0],
        b,
        undefined,
        { meId: "me-B" },
      );
    const neverPrivateEra = async (served = false) => {
      const lib = await compareWithFriend(A, B, { kind: "library" });
      if (!lib.ok) throw new Error(lib.error);
      expect(JSON.stringify(lib)).not.toContain("B PRIVATE-SECRET");
      const uris = await friendDiffUris(A, B, { kind: "library" }, "onlyTheirs");
      if (!uris.ok) throw new Error(uris.error);
      expect(uris.uris).not.toContain("spotify:track:Bp");
      const p = await friendPlaylists(A, B);
      if (!p.ok) throw new Error(p.error);
      const one = await compareWithFriend(A, B, { kind: "playlists", mine: "A-own", theirs: playlistHandle(A, B, "B-private")! });
      if (served) expect(one).toMatchObject({ ok: true, onlyTheirs: { count: 1 } });
      else expect(one).toEqual({ ok: false, error: "That playlist isn't available." });
      expect(JSON.stringify(one)).not.toContain("B PRIVATE-SECRET");
      return { lib, playlists: p };
    };

    // The scan that reads the list (B-private now public, at a new snapshot) is cut before its songs.
    let reads = 0;
    expect(
      await scan("B-private-v3", async () => {
        reads++;
        throw new DeadlineError("playlist tracks");
      }),
    ).toBe(false);
    expect(reads).toBe(1);
    expect((await b.getStoredPlaylists()).find((p) => p.id === "B-private")?.isPublic).toBe(true);
    // Left out, with no error: the rest of B's public library is still served.
    const cut = await neverPrivateEra();
    expect(cut.lib.onlyTheirs.songs.map((s) => s.title)).toEqual(["B only one"]);
    expect(cut.playlists.theirs.map((p) => p.name)).toEqual(["B own mix"]);

    // A list stored with the flag and no snapshot at all (a playlist row written outside a scan) is
    // left out too.
    await b.storePlaylists(
      (await b.getStoredPlaylists()).map((p) => ({ ...p, snapshot: p.id === "B-private" ? undefined : `${p.id}-v1` })),
      "me-B",
    );
    await neverPrivateEra();

    // The next scan reads the songs at the snapshot the list reports: the current songs are served.
    const now = tr("Bn", "B now public", "B");
    expect(await scan("B-private-v3", async (id) => (id === "B-private" ? [now] : []))).toBe(true);
    const done = await neverPrivateEra(true);
    expect(done.lib.onlyTheirs.songs.map((s) => s.title).sort()).toEqual(["B now public", "B only one"]);
    expect(done.playlists.theirs.map((p) => p.name).sort()).toEqual(["B PRIVATE-NAME", "B own mix"]);
  });

  // Lane 72737 (review of 72730): plsnap must name the version the stored songs are.
  describe("plsnap names the version of the stored songs (lane 72737)", () => {
    const b = () => forUserAt(B, DB(B));
    const theirTitles = async () => {
      const lib = await compareWithFriend(A, B, { kind: "library" });
      if (!lib.ok) throw new Error(lib.error);
      return lib.onlyTheirs.songs.map((x) => x.title).sort();
    };
    const listed = async (ownSnap: string) =>
      (await b().getStoredPlaylists()).map((p) => ({ ...p, public: p.isPublic, snapshot: p.id === "B-own" ? ownSnap : `${p.id}-v1` }));
    const scan = async (ownSnap: string, after: string, read: Track[]) => {
      const list = await listed(ownSnap);
      return syncLibrary(
        {
          me: async () => ({ id: "me-B" }),
          myPlaylistsAll: async () => list,
          savedTracksHead: async () => ({ total: 0, topAddedAt: null }),
          savedTracksPage: async () => ({ tracks: [], total: 0, topAddedAt: null, next: null }),
          playlistTracks: async () => read,
          playlistSnapshot: async () => after,
        } as unknown as Parameters<typeof syncLibrary>[0],
        b(),
        undefined,
        { meId: "me-B" },
      );
    };
    const secret = tr("Bx", "B ADDED-WHILE-PRIVATE", "B");

    it("a public playlist made private and added to between the list read and its tracks read is not served", async () => {
      expect(await theirTitles()).toEqual(["B only one"]);
      // The list reads B-own public at v2; then B makes it private and adds a song (v3) before the
      // scan reads its tracks.
      expect(await scan("B-own-v2", "B-own-v3", [SHARED, tr("B1", "B only one", "B"), secret])).toBe(true);
      expect(await b().getPlaylistSnapshot("B-own")).toBeNull();
      expect(JSON.stringify(await compareWithFriend(A, B, { kind: "library" }))).not.toContain("ADDED-WHILE-PRIVATE");
      expect(await theirTitles()).toEqual([]);
      // The next scan lists it at its new version (private): nothing; at a version read on both sides: served.
      expect(await scan("B-own-v4", "B-own-v4", [SHARED, tr("B1", "B only one", "B")])).toBe(true);
      expect(await b().getPlaylistSnapshot("B-own")).toBe("B-own-v4");
      expect(await theirTitles()).toEqual(["B only one"]);
    });

    it("a failed snapshot re-read stores the songs without a snapshot; a 429 stops the scan", async () => {
      const list = await listed("B-own-v2");
      const sp = (after: () => Promise<string>) =>
        ({
          me: async () => ({ id: "me-B" }),
          myPlaylistsAll: async () => list,
          savedTracksHead: async () => ({ total: 0, topAddedAt: null }),
          savedTracksPage: async () => ({ tracks: [], total: 0, topAddedAt: null, next: null }),
          playlistTracks: async () => [SHARED, secret],
          playlistSnapshot: after,
        }) as unknown as Parameters<typeof syncLibrary>[0];
      await expect(syncLibrary(sp(async () => Promise.reject(new SpotifyError(429, "{}"))), b(), undefined, { meId: "me-B" })).rejects.toThrow();
      expect(await b().getPlaylistSnapshot("B-own")).toBe("B-own-v1");
      expect(await syncLibrary(sp(async () => Promise.reject(new SpotifyError(502, "{}"))), b(), undefined, { meId: "me-B" })).toBe(true);
      expect(await b().getPlaylistSnapshot("B-own")).toBeNull();
      expect(await theirTitles()).toEqual([]);
    });

    it("a tracks write with no snapshot drops the old plsnap, so the new songs wait for a scan", async () => {
      expect(await theirTitles()).toEqual(["B only one"]);
      // As actions.ts's playlistTracksCached and resumePlaylist write a read with no snapshot.
      await b().storePlaylistTracks("B-own", [SHARED, secret]);
      expect(await b().getPlaylistSnapshot("B-own")).toBeNull();
      expect(await theirTitles()).toEqual([]);
    });

    it("an unconfirmed snapshot (read before the tracks only) is dropped when it is the one the list reports public, kept otherwise", async () => {
      // As the playlist page and the tracks route store: header, then tracks.
      await b().storePlaylistTracks("B-own", [SHARED, secret], "B-own-v1");
      expect(await b().getPlaylistSnapshot("B-own")).toBeNull();
      expect(await theirTitles()).toEqual([]);
      await b().storePlaylistTracks("B-own", [SHARED, secret], "B-own-v9");
      expect(await b().getPlaylistSnapshot("B-own")).toBe("B-own-v9");
      await b().storePlaylistTracks("B-private", [secret], "B-private-v2");
      expect(await b().getPlaylistSnapshot("B-private")).toBe("B-private-v2");
      expect(await theirTitles()).toEqual([]);
    });
  });

  it("each side's view holds only its own pairs", async () => {
    await link(C, A);
    const b = await readFriendsView(B, NOW);
    expect(b.links.map((l) => l.other)).toEqual([A]);
    expect(JSON.stringify(b)).not.toContain(C);
    expect((await linkedFriends(A)).map((f) => f.uid).sort()).toEqual([B, C].sort());
  });
});

describe("the consent statements (FRIENDS.md §2)", () => {
  it("refuses my own code, an expired code, a used code, and a second row for a pair", async () => {
    await setFriendCode(A, "own", "a", NOW + 1000, NOW);
    expect(await redeemFriendCode(A, "own", "a", "1111", NOW)).toEqual({ ok: false, why: "refused" });
    await setFriendCode(B, "old", "b", NOW - 1, NOW);
    expect(await redeemFriendCode(A, "old", "a", "1111", NOW)).toEqual({ ok: false, why: "refused" });
    await setFriendCode(B, "once", "b", NOW + 1000, NOW);
    expect(await redeemFriendCode(A, "once", "a", "1111", NOW)).toMatchObject({ ok: true });
    expect(await redeemFriendCode(C, "once", "c", "1111", NOW + 1)).toEqual({ ok: false, why: "refused" });
    await setFriendCode(B, "again", "b", NOW + 1000, NOW);
    expect(await redeemFriendCode(A, "again", "a", "1111", NOW + 2)).toEqual({ ok: false, why: "refused" });
    expect(await sql("SELECT count(*) AS n FROM friend_links")).toEqual([expect.objectContaining({ n: 1 })]);
  });

  it("a disabled maker's code answers the same refusal as a wrong one", async () => {
    await setFriendCode(B, "code-b", "b", NOW + 1000, NOW);
    await sql("UPDATE users SET status = 'disabled' WHERE uid = :u", { u: B });
    expect(await redeemFriendCode(A, "code-b", "a", "1111", NOW)).toEqual({ ok: false, why: "refused" });
    expect(await redeemFriendCode(A, "no-such", "a", "1111", NOW)).toEqual({ ok: false, why: "refused" });
  });

  it("only the one who did not ask accepts; no one outside the pair can", async () => {
    await request(B, A);
    expect(await acceptFriend(A, B, "4071", NOW)).toBe("none");
    expect(await acceptFriend(C, A, "4071", NOW)).toBe("none");
    expect(await acceptFriend(C, B, "4071", NOW)).toBe("none");
    expect(await linkedFriend(A, B)).toBeNull();
    expect(await acceptFriend(B, A, "4071", NOW)).toBe("linked");
    expect(await linkedFriend(A, B)).toMatchObject({ uid: B, dbName: DB(B) });
  });

  it("the maker accepts only with the number the asker holds, and never receives it", async () => {
    await request(B, A);
    const asker = (await readFriendsView(A, NOW)).links[0];
    const maker = (await readFriendsView(B, NOW)).links[0];
    expect(asker).toMatchObject({ askedByMe: true, checkNo: "4071" });
    expect(maker.askedByMe).toBe(false);
    expect(maker).not.toHaveProperty("checkNo");
    expect(JSON.stringify(await readFriendsView(B, NOW))).not.toContain("4071");
    expect(await acceptFriend(B, A, "1234", NOW)).toBe("wrong");
    expect(await acceptFriend(B, A, "", NOW)).toBe("wrong");
    expect(await linkedFriend(A, B)).toBeNull();
    expect(await acceptFriend(B, A, "4071", NOW)).toBe("linked");
  });

  it(`${FRIEND_ACCEPT_TRIES} wrong numbers delete the request`, async () => {
    await request(B, A);
    for (let i = 1; i < FRIEND_ACCEPT_TRIES; i++) expect(await acceptFriend(B, A, "0000", NOW)).toBe("wrong");
    expect(await acceptFriend(B, A, "0000", NOW)).toBe("dead");
    expect(await acceptFriend(B, A, "4071", NOW)).toBe("none");
    expect(await sql("SELECT count(*) AS n FROM friend_links")).toEqual([expect.objectContaining({ n: 0 })]);
  });

  it("a pending row says nothing about the other side's account; SIGNUPS=owner shows nothing", async () => {
    await request(B, A);
    await sql("UPDATE users SET status = 'disabled' WHERE uid = :u", { u: A });
    expect((await readFriendsView(B, NOW)).links[0]).not.toHaveProperty("otherActive");
    await sql("UPDATE users SET status = 'active' WHERE uid = :u", { u: A });
    expect(await acceptFriend(B, A, "4071", NOW)).toBe("linked");
    expect((await readFriendsView(B, NOW)).links[0]).toMatchObject({ otherActive: true });
    vi.stubEnv("SIGNUPS", "owner");
    expect(await readFriendsView(B, NOW)).toEqual(EMPTY_FRIENDS_VIEW);
    expect(await readFriendsView(A, NOW)).toEqual(EMPTY_FRIENDS_VIEW);
  });

  it("expired codes go on every make and redeem, not only in the daily sweep", async () => {
    await setFriendCode(B, "stale-b", "b", NOW + 1000, NOW);
    await setFriendCode(C, "stale-c", "c", NOW + 1000, NOW);
    await setFriendCode(A, "fresh-a", "a", NOW + 1_000_000, NOW + 2000);
    expect(await sql("SELECT code_hash FROM friend_codes ORDER BY code_hash")).toEqual([expect.objectContaining({ code_hash: "fresh-a" })]);
    await setFriendCode(B, "stale-b2", "b", NOW + 3000, NOW + 2000);
    expect(await redeemFriendCode(C, "no-such", "c", "1111", NOW + 5000)).toEqual({ ok: false, why: "refused" });
    expect((await sql("SELECT code_hash FROM friend_codes")).map((r) => r.code_hash)).toEqual(["fresh-a"]);
  });

  it("caps rows per person", async () => {
    const others = "defghijk".split("").map((ch) => mintUid(ch.repeat(12)));
    for (const o of others) await nameDb(o, DB(o));
    for (const o of others.slice(0, FRIEND_CAP)) await request(o, A);
    await setFriendCode(others[FRIEND_CAP], "one-more", "x", NOW + 1000, NOW);
    expect(await redeemFriendCode(A, "one-more", "a", "1111", NOW)).toEqual({ ok: false, why: "my-cap" });
  });
});

describe("the disclosure (Rem, Dec 23: every playlist you own that is public)", () => {
  it("names public owned playlists and rules out Liked Songs, private and followed or collaborative ones", () => {
    // friends-client.tsx's DISCLOSURE, read as source (the module is a client component).
    const src = readFileSync("src/app/(app)/friends/friends-client.tsx", "utf8");
    const DISCLOSURE = /export const DISCLOSURE =\s*"([^"]+)"/.exec(src)?.[1] ?? "";
    expect(DISCLOSURE).toContain("sees the songs in every playlist you own that is public on Spotify");
    expect(DISCLOSURE).toContain("never see your Liked Songs, your private playlists, playlists you only follow or collaborate on");
    expect(DISCLOSURE).not.toContain("private ones included");
    expect(DISCLOSURE).not.toMatch(/sees your Liked Songs/);
    // The tab labels: tests/friends-client-render.test.ts.
    expect(src).not.toMatch(/compare your libraries|Compare libraries|with your library on|with your library yet/);
  });
});
