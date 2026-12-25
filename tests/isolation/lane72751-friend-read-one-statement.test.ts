// Lane 72751: a friend's read checks a playlist and reads its songs in one statement, and a stored list
// vouches for no songs read after its own read began. docs/FRIENDS.md §3, §4.
import { createClient } from "@libsql/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Runs `hook` once, right after the first read that looks at a `plsnap:` row: a store by another
// writer landing between the check of a playlist and whatever is read next.
const race = vi.hoisted(() => ({ hook: null as null | (() => Promise<void>), ran: 0, sent: null as null | string[] }));
vi.mock("@libsql/client", async (orig) => {
  const real = await orig<typeof import("@libsql/client")>();
  const text = (s: unknown) => (typeof s === "string" ? s : (s as { sql: string }).sql);
  const after = async (sqls: string[]) => {
    race.sent?.push(...sqls);
    if (!race.hook || !sqls.some((q) => /^\s*(SELECT|WITH)\b/.test(q) && q.includes("plsnap:"))) return;
    const h = race.hook;
    race.hook = null;
    race.ran++;
    await h();
  };
  return {
    ...real,
    createClient: (cfg: Parameters<typeof real.createClient>[0]) => {
      const c = real.createClient(cfg);
      const execute = c.execute.bind(c) as (s: unknown) => Promise<unknown>;
      const batch = c.batch.bind(c) as (s: unknown[], m?: unknown) => Promise<unknown>;
      Object.assign(c, {
        execute: async (s: unknown) => {
          const out = await execute(s);
          await after([text(s)]);
          return out;
        },
        batch: async (ss: unknown[], mode?: unknown) => {
          const out = await batch(ss, mode);
          await after(ss.map(text));
          return out;
        },
      });
      return c;
    },
  };
});
vi.mock("@/lib/auth", () => ({ freshStoredAccessToken: async () => null }));

import { acceptFriend, redeemFriendCode, setFriendCode } from "@/lib/app-db";
import { BACKUP_PREFIX } from "@/lib/clean/names";
import { forUserAt } from "@/lib/db";
import { compareWithFriend, friendDiffUris, friendPlaylists, playlistHandle } from "@/lib/friends/cross";
import { syncLibrary } from "@/lib/sync/library";
import type { Track } from "@/lib/spotify/types";
import { A, B, nameDb, useUserFiles } from "./user-dbs";

const NOW = Date.now();
let run = 0;
const DB = (u: string) => `lb-u-${u}-${run}`;
const tr = (id: string, title: string): Track => ({ id, title, artist: "Art", uri: `spotify:track:${id}`, album: "al", albumImage: null });
const X = tr("x", "X");
const Y = tr("y", "Y");
const Z = tr("z", "Z");
const SECRET = tr("sec", "PRIVATE-ERA");
const CONFIRMED = { confirmed: true };
const b = () => forUserAt(B, DB(B));
const row = (id: string, snapshot: string, isPublic: boolean | null = true, over: { name?: string; image?: string } = {}) => ({
  id, snapshot, name: id, ownerId: "me-B", image: null as string | null, trackCount: 1, isPublic, collaborative: false, ...over,
});
const library = async () => {
  const r = await compareWithFriend(A, B, { kind: "library" });
  if (!r.ok) throw new Error(r.error);
  return r.onlyTheirs.songs.map((s) => s.title);
};
const onePlaylist = (id: string) => compareWithFriend(A, B, { kind: "playlists", mine: "pa", theirs: playlistHandle(A, B, id)! });
const GONE = { ok: false, error: "That playlist isn't available." };

beforeEach(async () => {
  run++;
  useUserFiles();
  Object.assign(race, { hook: null, ran: 0, sent: null });
  vi.stubEnv("SIGNUPS", "invite");
  vi.stubEnv("FRIENDS_LINKING", "on");
  vi.stubEnv("AUTH_SECRET", "lane-72751-secret-0123456789abcdef");
  for (const u of [A, B]) await nameDb(u, DB(u));
  const a = forUserAt(A, DB(A));
  await a.storePlaylists([{ ...row("pa", "pa-1", false), ownerId: "me-A" }], "me-A");
  await a.storePlaylistTracks("pa", [Y], "pa-1");
  await setFriendCode(B, "code-b", "Bee", NOW + 3_600_000, NOW);
  expect(await redeemFriendCode(A, "code-b", "Ay", "1234", NOW)).toMatchObject({ ok: true });
  expect(await acceptFriend(B, A, "1234", NOW)).toBe("linked");
  await b().setLibrarySyncedAt();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe("the check and the songs are one statement", () => {
  beforeEach(async () => {
    await b().storePlaylists([row("other", "o1"), row("own", "v2")], "me-B");
    await b().storePlaylistTracks("other", [Z], "o1", CONFIRMED);
    await b().storePlaylistTracks("own", [X], "v2", CONFIRMED);
  });

  // B made the playlist private and added a song; what then lands in the store.
  const stores: [string, () => Promise<void>][] = [
    ["a page visit's store of the private era", async () => void (await b().storePlaylistTracks("own", [X, SECRET], "v3"))],
    [
      "a scan's store of the list, now private, and its songs",
      async () => {
        await b().storePlaylists([row("other", "o1"), row("own", "v3", false)], "me-B");
        await b().storePlaylistTracks("own", [X, SECRET], "v3");
      },
    ],
  ];

  it.each(stores)("library compare and save: %s, landing right after the check, is not served", async (_, store) => {
    race.hook = store;
    expect(await library()).toEqual(["Z", "X"]); // the version the snapshot vouched for
    expect(race.ran).toBe(1);
    expect(await library()).toEqual(["Z"]);
    expect(await friendDiffUris(A, B, { kind: "library" }, "onlyTheirs")).toMatchObject({ ok: true, uris: [Z.uri] });
  });

  it.each(stores)("playlist compare: %s, landing after the handle is matched, refuses", async (_, store) => {
    expect(await onePlaylist("own")).toMatchObject({ ok: true, onlyTheirs: { songs: [{ title: "X" }] } });
    race.hook = store;
    expect(await onePlaylist("own")).toEqual(GONE);
    expect(race.ran).toBe(1);
  });

  it("each read of the friend's songs carries its own check", async () => {
    race.sent = [];
    await library();
    await onePlaylist("own");
    const songs = race.sent.filter((q) => /playlist_tracks/.test(q) && /public_snaps|plsnap/.test(q));
    expect(songs).toHaveLength(2);
    for (const q of songs) for (const part of ["public_snaps", "plsnap:", "is_public = 1", "me_id"]) expect(q).toContain(part);
    // The whole-table read of meta's plsnap rows is gone from a friend's read.
    expect(race.sent.filter((q) => /LIKE 'plsnap:%'/.test(q))).toEqual([]);
  });

  it("songs come in list order, then playlist order, a repeat at its first place", async () => {
    const [p, q, r2] = ["P", "Q", "R"].map((t) => tr(t.toLowerCase(), t));
    await b().storePlaylists([row("own", "v2"), row("aaa", "a1")], "me-B");
    await b().storePlaylistTracks("own", [r2, X, p], "v2", CONFIRMED);
    await b().storePlaylistTracks("aaa", [q, p, Z], "a1", CONFIRMED);
    expect(await library()).toEqual(["R", "X", "P", "Q", "Z"]);
    expect(await onePlaylist("aaa")).toMatchObject({ onlyTheirs: { songs: [{ title: "Q" }, { title: "P" }, { title: "Z" }] } });
  });

  it("an empty public playlist is served empty, not refused", async () => {
    await b().storePlaylists([row("own", "v2"), row("empty", "e1")], "me-B");
    await b().storePlaylistTracks("empty", [], "e1", CONFIRMED);
    expect(await onePlaylist("empty")).toMatchObject({ ok: true, onlyTheirs: { count: 0 }, onlyMine: { count: 1 } });
    expect(await library()).toEqual(["X"]);
  });

  it("each filter still holds on its own: private, unknown, collaborative, backup, not owned, no snapshot, no list yet", async () => {
    const listed = [
      row("own", "s"),
      row("priv", "s", false),
      row("unk", "s", null),
      { ...row("collab", "s"), collaborative: true },
      { ...row("collabunk", "s"), collaborative: null },
      row("bk", "s", true, { name: `${BACKUP_PREFIX}own` }),
      { ...row("fol", "s"), ownerId: "someone-else" },
      { ...row("nosnap", "s"), snapshot: null },
      row("moved", "s2"),
    ];
    await b().storePlaylists(listed, "me-B");
    for (const p of listed) await b().storePlaylistTracks(p.id, [tr(`t-${p.id}`, p.id)], "s", CONFIRMED);
    expect(await library()).toEqual(["own"]);
    expect(await friendPlaylists(A, B)).toMatchObject({ ok: true, theirs: [{ name: "own", trackCount: 1 }] });
    for (const p of listed.slice(1)) expect(await onePlaylist(p.id), p.id).toEqual(GONE);
    // A `public_snaps` that is missing or does not parse serves nothing, and does not fail the read.
    const c = createClient({ url: (process.env.STORE_URL_TEMPLATE as string).replace("{db}", DB(B)) });
    try {
      for (const v of ["not json", "[]", "7"]) {
        await c.execute({ sql: "UPDATE meta SET value = :v WHERE key = 'public_snaps'", args: { v } });
        expect(await library(), v).toEqual([]);
      }
      await c.execute("DELETE FROM meta WHERE key = 'public_snaps'");
      expect(await library()).toEqual([]);
      expect(await friendPlaylists(A, B)).toMatchObject({ ok: true, theirs: [] });
    } finally {
      c.close();
    }
  });
});

describe("a stored list vouches for no songs read after its own read began", () => {
  type Listed = ReturnType<typeof row>;
  /** A scan whose list read answers `list`; `during` runs after Spotify answered it, before it is stored. */
  const scan = (list: Listed[], now: { tracks: Track[]; snapshot: string }, during: () => Promise<unknown> = async () => {}, reads: string[] = []) =>
    syncLibrary(
      {
        me: async () => ({ id: "me-B" }),
        myPlaylistsAll: async () => {
          await during();
          return list.map((p) => ({ ...p, public: p.isPublic }));
        },
        savedTracksHead: async () => ({ total: 0, topAddedAt: null }),
        savedTracksPage: async () => ({ tracks: [], total: 0, topAddedAt: null, next: null }),
        playlistTracks: async (id: string) => (reads.push(id), now.tracks),
        playlistSnapshot: async () => now.snapshot,
      } as unknown as Parameters<typeof syncLibrary>[0],
      b(),
      undefined,
      { meId: "me-B" },
    );
  beforeEach(async () => {
    expect(await scan([row("own", "v1")], { tracks: [X], snapshot: "v1" })).toBe(true);
    expect(await library()).toEqual(["X"]);
  });

  // A page visit read the header at v2, public; the list read v2, public; B made the playlist private
  // and added a song (v3); the visit read the songs and stored them under v2 before the scan stored
  // its list. One case per write path of storePlaylists.
  it.each([
    ["unchanged", row("own", "v2")],
    ["image-only", row("own", "v2", true, { image: "https://i.scdn.co/new" })],
    ["rewrite", row("own", "v2", true, { name: "renamed" })],
  ])("a visit's private-era songs stored while the list was being read are not served (%s list)", async (_, listed) => {
    const visit = () => b().storePlaylistTracks("own", [X, SECRET], "v2");
    expect(await scan([listed], { tracks: [X, SECRET], snapshot: "v3" }, visit)).toBe(true);
    expect(await library()).toEqual([]);
    expect(await onePlaylist("own")).toEqual(GONE);
    // Public again without the song, at a version read on both sides: served.
    expect(await scan([row("own", "v4")], { tracks: [X], snapshot: "v4" })).toBe(true);
    expect(await library()).toEqual(["X"]);
  });

  it("a visit well before the list read still spares the scan its read, and is served", async () => {
    await b().storePlaylistTracks("own", [X, Z], "v2");
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + 5 * 60_000);
    const reads: string[] = [];
    expect(await scan([row("own", "v2")], { tracks: [X, Z], snapshot: "v2" }, undefined, reads)).toBe(true);
    expect(reads).toEqual([]);
    expect(await library()).toEqual(["X", "Z"]);
  });

  it("an entry the last list already held keeps its confirmed plsnap", async () => {
    const reads: string[] = [];
    expect(await scan([row("own", "v1")], { tracks: [X], snapshot: "v1" }, undefined, reads)).toBe(true);
    expect(reads).toEqual([]);
    expect(await library()).toEqual(["X"]);
  });

  it("a list stored with no read time vouches for nothing stored before it", async () => {
    await b().storePlaylistTracks("own", [X, SECRET], "v2");
    await b().storePlaylists([row("own", "v2")], "me-B");
    expect(await b().getPlaylistSnapshot("own")).toBeNull();
    expect(await library()).toEqual([]);
  });
});
