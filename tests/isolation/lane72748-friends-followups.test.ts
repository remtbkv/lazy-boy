// Lane 72748: the fixes to the review of fix/72737-friends-followups (lane 72742), the cases its own
// tests (lane72742-review.test.ts) do not reach. docs/FRIENDS.md §4, §6 step 4.
import { createClient } from "@libsql/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Runs `hook` once, between storePlaylistTracks's read of the stored rows and its batch.
const race = vi.hoisted(() => ({ hook: null as null | (() => Promise<void>), ran: 0 }));
vi.mock("@libsql/client", async (orig) => {
  const real = await orig<typeof import("@libsql/client")>();
  return {
    ...real,
    createClient: (cfg: Parameters<typeof real.createClient>[0]) => {
      const c = real.createClient(cfg);
      const execute = c.execute.bind(c) as (s: unknown) => Promise<unknown>;
      (c as unknown as { execute: unknown }).execute = async (s: unknown) => {
        const out = await execute(s);
        const q = typeof s === "string" ? s : (s as { sql: string }).sql;
        if (race.hook && /FROM playlist_tracks WHERE playlist_id = :pid ORDER BY position/.test(q)) {
          const h = race.hook;
          race.hook = null;
          race.ran++;
          await h();
        }
        return out;
      };
      return c;
    },
  };
});
vi.mock("@/lib/auth", () => ({ freshStoredAccessToken: async () => null }));

import { acceptFriend, friendSweeps, FRIENDS_LINKING_FRESH_MS, getAppMeta, redeemFriendCode, setFriendCode, stampFriendsLinking } from "@/lib/app-db";
import { forUserAt } from "@/lib/db";
import { compareWithFriend, queueForFriend } from "@/lib/friends/cross";
import { spotifyClient } from "@/lib/spotify";
import type { Track } from "@/lib/spotify/types";
import { A, B, nameDb, useUserFiles } from "./user-dbs";

const NOW = Date.now();
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
let run = 0;
const DB = (u: string) => `lb-u-${u}-${run}`;
const tr = (id: string, title: string): Track => ({ id, title, artist: "Art", uri: `spotify:track:${id}`, album: "al", albumImage: null });
const X = tr("x", "X");
const Y = tr("y", "Y");
const Z = tr("z", "Z");
const SECRET = tr("sec", "PRIVATE-ERA");
const b = () => forUserAt(B, DB(B));
const row = (id: string, snapshot: string, isPublic: boolean, ownerId = "me-B") => ({
  id, snapshot, name: id, ownerId, image: null, trackCount: 1, isPublic, collaborative: false,
});
const CONFIRMED = { confirmed: true };
async function sql(q: string, args: Record<string, string | number> = {}) {
  const c = createClient({ url: process.env.APP_DATABASE_URL as string });
  try {
    return (await c.execute({ sql: q, args })).rows;
  } finally {
    c.close();
  }
}
const live = (t: number) =>
  sql("INSERT INTO app_meta (key, value) VALUES ('friends_linking', :v) ON CONFLICT(key) DO UPDATE SET value = excluded.value", { v: `on:${t}` });
const sweepLive = async (t: number) => {
  await live(t);
  return (await friendSweeps(t)).expired;
};
const titles = async () => {
  const r = await compareWithFriend(A, B, { kind: "library" });
  if (!r.ok) throw new Error(r.error);
  return r.onlyTheirs.songs.map((s) => s.title).sort();
};

beforeEach(async () => {
  run++;
  useUserFiles();
  race.hook = null;
  race.ran = 0;
  vi.stubEnv("SIGNUPS", "invite");
  vi.stubEnv("FRIENDS_LINKING", "on");
  vi.stubEnv("AUTH_SECRET", "lane-72748-secret-0123456789abcdef");
  for (const u of [A, B]) await nameDb(u, DB(u));
  const a = forUserAt(A, DB(A));
  await a.storePlaylists([row("pa", "pa-1", false, "me-A")], "me-A");
  await a.storePlaylistTracks("pa", [Y], "pa-1");
  await setFriendCode(B, "code-b", "Bee", NOW + HOUR, NOW);
  expect(await redeemFriendCode(A, "code-b", "Ay", "1234", NOW)).toMatchObject({ ok: true });
  expect(await acceptFriend(B, A, "1234", NOW)).toBe("linked");
  await b().setLibrarySyncedAt();
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("F5: rows that moved between the diff read and the batch are vouched for by no snapshot", () => {
  /** Stored: the private era's songs; the list now reports the playlist public at v2, whose songs are `now`. */
  const wentPublic = async (stored: Track[]) => {
    await b().storePlaylists([row("own", "v1", false)], "me-B");
    await b().storePlaylistTracks("own", stored, "v1");
    await b().storePlaylists([row("own", "v2", true)], "me-B");
  };
  const raceOnce = async (hook: () => Promise<unknown>, write: () => Promise<unknown>) => {
    race.hook = async () => void (await hook());
    await write();
    expect(race.ran).toBe(1);
  };

  it("one song removed from the stored rows, which shifts the rest up", async () => {
    await wentPublic([Z, X, SECRET]);
    await raceOnce(
      () => b().removeCachedPlaylistTrack("own", Z.uri),
      () => b().storePlaylistTracks("own", [Z, X], "v2", CONFIRMED),
    );
    expect(await titles()).toEqual([]);
    await b().storePlaylistTracks("own", [Z, X], "v2", CONFIRMED); // the next scan
    expect(await titles()).toEqual(["X", "Z"]);
  });

  it("a first store of a playlist with no rows, and a private-era store landing first", async () => {
    await b().storePlaylists([row("own", "v2", true)], "me-B");
    await raceOnce(
      () => b().storePlaylistTracks("own", [X, SECRET], "v1"),
      () => b().storePlaylistTracks("own", [X], "v2", CONFIRMED),
    );
    expect(await titles()).toEqual([]);
    await b().storePlaylistTracks("own", [X], "v2", CONFIRMED);
    expect(await titles()).toEqual(["X"]);
  });

  it("the scan's confirmed store landing inside an unconfirmed one of private-era songs", async () => {
    await wentPublic([X, SECRET]);
    await raceOnce(
      () => b().storePlaylistTracks("own", [X], "v2", CONFIRMED),
      () => b().storePlaylistTracks("own", [X, SECRET], "v2"),
    );
    expect(await b().getPlaylistSnapshot("own")).toBeNull();
    expect(await titles()).toEqual([]);
  });

  it("two stores in the same millisecond still differ", async () => {
    vi.spyOn(Date.prototype, "toISOString").mockReturnValue("2026-12-24T20:00:00.000Z");
    await wentPublic([X]);
    await raceOnce(
      () => b().storePlaylistTracks("own", [X, SECRET], "v1"),
      () => b().storePlaylistTracks("own", [X], "v2", CONFIRMED),
    );
    expect(await b().getPlaylistSnapshot("own")).toBeNull();
  });
});

describe("F1: a confirmed plsnap outlives only a write that changes no stored row", () => {
  beforeEach(async () => {
    await b().storePlaylists([row("own", "v2", true)], "me-B");
    await b().storePlaylistTracks("own", [X, Y], "v2", CONFIRMED);
    expect(await titles()).toEqual(["X"]); // Y is A's too
  });

  it.each([["the listed snapshot", "v2"], ["no snapshot", undefined]])("the same songs with %s keep it", async (_, snap) => {
    await b().storePlaylistTracks("own", [X, Y], snap);
    expect(await b().getPlaylistSnapshot("own")).toBe("v2");
    expect(await titles()).toEqual(["X"]);
  });

  it.each([
    ["a song added", [X, Y, SECRET]],
    ["a song swapped", [X, SECRET]],
    ["a song gone", [X]],
    ["a song re-added", [X, { ...Y, addedAt: "2026-12-24T00:00:00Z" }]],
  ])("%s drops it", async (_, songs) => {
    await b().storePlaylistTracks("own", songs, "v2");
    expect(await b().getPlaylistSnapshot("own")).toBeNull();
    expect(await titles()).toEqual([]);
  });

  it("the same songs under an older plsnap are not vouched for by an unconfirmed listed one", async () => {
    await b().storePlaylists([row("own", "v3", true)], "me-B");
    await b().storePlaylistTracks("own", [X, Y], "v3");
    expect(await b().getPlaylistSnapshot("own")).toBeNull();
    expect(await titles()).toEqual([]);
  });

  it("the same songs do not keep it when the stored rows moved during the write", async () => {
    race.hook = async () => void (await b().storePlaylistTracks("own", [X, Y, SECRET], "v2", CONFIRMED));
    await b().storePlaylistTracks("own", [X, Y], "v2");
    expect(race.ran).toBe(1);
    expect(await titles()).toEqual([]);
  });
});

it("F2: public_snaps holds only the user's own public playlists", async () => {
  await b().storePlaylists([row("own", "v1", true), row("priv", "p1", false), row("fol", "f1", true, "someone-else")], "me-B");
  const c = createClient({ url: (process.env.STORE_URL_TEMPLATE as string).replace("{db}", DB(B)) });
  try {
    const { rows } = await c.execute("SELECT value FROM meta WHERE key = 'public_snaps'");
    expect(JSON.parse(String(rows[0].value))).toEqual({ own: "v1" });
  } finally {
    c.close();
  }
});

describe("F4: the confirm read on the patient client ends by its deadline", () => {
  const client = () => spotifyClient(B, { uid: B, accessToken: "tok" }, true, "test");

  it("a hanging answer is given up at the deadline, not after four 10 s sends", async () => {
    const fetched = vi.fn(
      (_url: unknown, init: RequestInit) => new Promise<Response>((_, no) => init.signal?.addEventListener("abort", () => no(init.signal?.reason))),
    );
    vi.stubGlobal("fetch", fetched);
    const t = Date.now();
    await expect(client().playlistSnapshot("own", { deadline: t + 400 })).rejects.toThrow();
    expect(Date.now() - t).toBeLessThan(3_000);
    expect(fetched).toHaveBeenCalledTimes(1);
  });

  it("past the deadline nothing is sent, and the next call without one is", async () => {
    const fetched = vi.fn(async () => Response.json({ snapshot_id: "v2" }));
    vi.stubGlobal("fetch", fetched);
    const sp = client();
    await expect(sp.playlistSnapshot("own", { deadline: Date.now() - 1 })).rejects.toThrow("deadline passed");
    expect(fetched).not.toHaveBeenCalled();
    expect(await sp.playlistSnapshot("own")).toBe("v2");
  });
});

describe("the held-song clock", () => {
  const song = { uri: Y.uri, title: "Y", artist: "Art" };
  const clockAt = async () => {
    const [r] = await sql("SELECT created_at, clock_at FROM friend_queue");
    return { created: Number(r.created_at), clock: Number(r.clock_at) };
  };

  it("F3: a pause of 14 hours, an off write, then 3 more leaves 17 hours, not 3 or 14", async () => {
    const t0 = Date.now();
    await queueForFriend(A, B, song);
    const { created } = await clockAt();
    const stop = created + 7 * DAY - HOUR; // delivery ends here with an hour to go
    await live(stop - FRIENDS_LINKING_FRESH_MS);
    const off = stop + 14 * HOUR;
    await stampFriendsLinking(false, off);
    expect(await getAppMeta("friends_linking")).toBe(`off:${off}:${stop}`);
    await stampFriendsLinking(true, off + 4 * MIN); // the off hold still counts from the off write
    expect(await getAppMeta("friends_linking")).toBe(`off:${off}:${stop}`);
    await stampFriendsLinking(false, off + HOUR); // still off: both times stay
    expect(await getAppMeta("friends_linking")).toBe(`off:${off}:${stop}`);
    const r = off + 3 * HOUR;
    await stampFriendsLinking(true, r);
    expect(await getAppMeta("friends_linking")).toBe(`on:${r}`);
    expect((await clockAt()).clock).toBe(r - 7 * DAY + 17 * HOUR);
    expect(t0).toBeLessThanOrEqual(created);
    expect(await sweepLive(r + 17 * HOUR - MIN)).toBe(0);
    expect(await sweepLive(r + 17 * HOUR + MIN)).toBe(1);
  });

  it("F6: 8 days of pings under SIGNUPS=owner, then invite again: the song keeps the 6 days it had left", async () => {
    await queueForFriend(A, B, song);
    const { created } = await clockAt();
    await stampFriendsLinking(true, created + DAY);
    vi.stubEnv("SIGNUPS", "owner");
    const paused = created + DAY + MIN;
    for (let t = paused; t < paused + 8 * DAY; t += 6 * HOUR) await stampFriendsLinking(true, t);
    expect(await getAppMeta("friends_linking")).toBe(`off:${paused}`);
    vi.stubEnv("SIGNUPS", "invite");
    const r = paused + 8 * DAY;
    await stampFriendsLinking(true, r);
    expect((await clockAt()).clock).toBe(created + 8 * DAY);
    expect(await sweepLive(r + 6 * DAY - 2 * MIN)).toBe(0);
    expect(await sweepLive(r + 6 * DAY)).toBe(1);
  });
});
