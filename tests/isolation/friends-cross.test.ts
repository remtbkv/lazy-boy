// docs/FRIENDS.md §2, §4: the cross-user path fails closed. Three synthetic users (A, B, C) in their
// own database files, made by production code; links made through app-db's own statements. Every
// refusal is checked two ways: the answer is the fixed sentence, and the friend's database was never
// opened (forUserAt, spied) and their token never read.
import { createClient } from "@libsql/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const spies = vi.hoisted(() => ({ opened: [] as string[], tokenReads: [] as string[] }));
vi.mock("@/lib/db", async (orig) => {
  const real = await orig<typeof import("@/lib/db")>();
  return {
    ...real,
    forUserAt: (uid: Parameters<typeof real.forUserAt>[0], db: string) => {
      spies.opened.push(uid);
      return real.forUserAt(uid, db);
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
  linkedFriend,
  linkedFriends,
  readFriendsView,
  redeemFriendCode,
  removeFriend,
  setFriendCode,
  FRIEND_CAP,
} from "@/lib/app-db";
import { forUserAt } from "@/lib/db";
import { compareWithFriend, friendDiffUris, friendPlaylists, NOT_LINKED, queueForFriend } from "@/lib/friends/cross";
import { mintUid, type Uid } from "@/lib/identity";
import type { Track } from "@/lib/spotify/types";
import { A, B, nameDb, useUserFiles } from "./user-dbs";

const C: Uid = mintUid("cccccccccccc");
const NOW = Date.now();
const DB = (u: Uid) => `lb-u-${u}`;
const tr = (id: string, title: string, artist: string): Track => ({ id, title, artist, uri: `spotify:track:${id}`, album: "al", albumImage: null });

const SHARED = tr("s1", "Shared Song", "Both");
async function seed(uid: Uid, tag: string): Promise<void> {
  const s = forUserAt(uid, DB(uid));
  const me = `me-${tag}`;
  await s.storePlaylists(
    [
      { id: `${tag}-own`, name: `${tag} own mix`, ownerId: me, image: null, trackCount: 2 },
      { id: `${tag}-followed`, name: `${tag} followed`, ownerId: "someone-else", image: null, trackCount: 1 },
    ],
    me,
  );
  await s.storePlaylistTracks(`${tag}-own`, [SHARED, tr(`${tag}1`, `${tag} only one`, tag)]);
  await s.storePlaylistTracks(`${tag}-followed`, [tr(`${tag}f`, `${tag} FOLLOWED-SECRET`, tag)]);
  await s.storeSavedTracks([tr(`${tag}2`, `${tag} only liked`, tag)]);
}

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
  expect(await setFriendCode(maker, hash, `name-of-${maker.slice(0, 1)}`, NOW + 3_600_000)).toBe(true);
  expect(await redeemFriendCode(asker, hash, `name-of-${asker.slice(0, 1)}`, "4071", NOW)).toMatchObject({ ok: true, other: maker });
}
async function link(maker: Uid, asker: Uid): Promise<void> {
  await request(maker, asker);
  expect(await acceptFriend(maker, asker, NOW)).toBe(true);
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

  it("compares libraries: owned playlists and Liked Songs only, followed playlists never", async () => {
    const r = await compareWithFriend(A, B, { kind: "library" });
    if (!r.ok) throw new Error(r.error);
    expect(r.name).toBe("name-of-b");
    expect(r.shared.songs.map((s) => s.title)).toEqual(["Shared Song"]);
    expect(r.onlyTheirs.songs.map((s) => s.title).sort()).toEqual(["B only liked", "B only one"]);
    expect(r.onlyMine.songs.map((s) => s.title).sort()).toEqual(["A only liked", "A only one"]);
    expect(JSON.stringify(r)).not.toContain("FOLLOWED-SECRET");
    expect(r.onlyTheirs.count).toBe(2);
    expect(spies.opened).toEqual([B]);
    // The friend sees that A compared.
    const seen = await readFriendsView(B, NOW);
    expect(seen.links[0]).toMatchObject({ other: A, state: "linked", theyReadAt: expect.any(Number) });
  });

  it("lists only their owned playlists, and refuses one they follow or one I do not own", async () => {
    const p = await friendPlaylists(A, B);
    expect(p).toMatchObject({ ok: true, theirs: [{ id: "B-own", name: "B own mix", trackCount: 2 }], mine: [{ id: "A-own" }] });
    expect(await compareWithFriend(A, B, { kind: "playlists", mine: "A-own", theirs: "B-followed" })).toEqual({
      ok: false,
      error: "That playlist isn't one of theirs anymore.",
    });
    expect(await compareWithFriend(A, B, { kind: "playlists", mine: "A-followed", theirs: "B-own" })).toEqual({
      ok: false,
      error: "Pick one of your own playlists.",
    });
    const d = await compareWithFriend(A, B, { kind: "playlists", mine: "A-own", theirs: "B-own" });
    expect(d).toMatchObject({ ok: true, shared: { count: 1 }, onlyTheirs: { count: 1 }, onlyMine: { count: 1 } });
  });

  it("the save recomputes the uris server-side", async () => {
    expect(await friendDiffUris(A, B, { kind: "library" }, "onlyTheirs")).toMatchObject({
      ok: true,
      uris: expect.arrayContaining(["spotify:track:B1", "spotify:track:B2"]),
      total: 2,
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
    await setFriendCode(A, "own", "a", NOW + 1000);
    expect(await redeemFriendCode(A, "own", "a", "1111", NOW)).toEqual({ ok: false, why: "refused" });
    await setFriendCode(B, "old", "b", NOW - 1);
    expect(await redeemFriendCode(A, "old", "a", "1111", NOW)).toEqual({ ok: false, why: "refused" });
    await setFriendCode(B, "once", "b", NOW + 1000);
    expect(await redeemFriendCode(A, "once", "a", "1111", NOW)).toMatchObject({ ok: true });
    expect(await redeemFriendCode(C, "once", "c", "1111", NOW + 1)).toEqual({ ok: false, why: "refused" });
    await setFriendCode(B, "again", "b", NOW + 1000);
    expect(await redeemFriendCode(A, "again", "a", "1111", NOW + 2)).toEqual({ ok: false, why: "refused" });
    expect(await sql("SELECT count(*) AS n FROM friend_links")).toEqual([expect.objectContaining({ n: 1 })]);
  });

  it("a disabled maker's code answers the same refusal as a wrong one", async () => {
    await setFriendCode(B, "code-b", "b", NOW + 1000);
    await sql("UPDATE users SET status = 'disabled' WHERE uid = :u", { u: B });
    expect(await redeemFriendCode(A, "code-b", "a", "1111", NOW)).toEqual({ ok: false, why: "refused" });
    expect(await redeemFriendCode(A, "no-such", "a", "1111", NOW)).toEqual({ ok: false, why: "refused" });
  });

  it("only the one who did not ask accepts; no one outside the pair can", async () => {
    await request(B, A);
    expect(await acceptFriend(A, B, NOW)).toBe(false);
    expect(await acceptFriend(C, A, NOW)).toBe(false);
    expect(await acceptFriend(C, B, NOW)).toBe(false);
    expect(await linkedFriend(A, B)).toBeNull();
    expect(await acceptFriend(B, A, NOW)).toBe(true);
    expect(await linkedFriend(A, B)).toMatchObject({ uid: B, dbName: DB(B) });
  });

  it("caps rows per person", async () => {
    const others = "defghijk".split("").map((ch) => mintUid(ch.repeat(12)));
    for (const o of others) await nameDb(o, DB(o));
    for (const o of others.slice(0, FRIEND_CAP)) await request(o, A);
    await setFriendCode(others[FRIEND_CAP], "one-more", "x", NOW + 1000);
    expect(await redeemFriendCode(A, "one-more", "a", "1111", NOW)).toEqual({ ok: false, why: "my-cap" });
  });
});
