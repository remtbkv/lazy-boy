// Lane 72742: adversarial review of fix/72737-friends-followups. Each case states the behavior the
// branch or docs/FRIENDS.md promises; a failing case is a finding.
import { createClient } from "@libsql/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Runs `hook` once, after the first SELECT of a playlist's stored rows (storePlaylistTracks's diff
// read): another writer committing between a writer's diff read and its batch.
const race = vi.hoisted(() => ({ hook: null as null | (() => Promise<void>) }));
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
          await h();
        }
        return out;
      };
      return c;
    },
  };
});
vi.mock("@/lib/auth", () => ({ freshStoredAccessToken: async () => null }));

import { acceptFriend, friendSweeps, redeemFriendCode, setFriendCode, stampFriendsLinking } from "@/lib/app-db";
import { reconcileClean } from "@/lib/clean/run";
import { forUserAt } from "@/lib/db";
import { compareWithFriend, queueForFriend } from "@/lib/friends/cross";
import { syncLibrary } from "@/lib/sync/library";
import type { Uid } from "@/lib/identity";
import type { Track } from "@/lib/spotify/types";
import { A, B, nameDb, useUserFiles } from "./user-dbs";

const NOW = Date.now();
const MIN = 60_000;
const DAY = 86_400_000;
// db.ts keeps its client per database name, so each test names its own.
let run = 0;
const DB = (u: Uid) => `lb-u-${u}-${run}`;
const tr = (id: string, title: string): Track => ({ id, title, artist: "Art", uri: `spotify:track:${id}`, album: "al", albumImage: null });
const X = tr("x", "X");
const Y = tr("y", "Y");
const SECRET = tr("sec", "PRIVATE-ERA");
const b = () => forUserAt(B, DB(B));
const row = (id: string, snapshot: string, owner = "me-B", pub: boolean | null = true) => ({
  id, snapshot, name: id, ownerId: owner, image: null, trackCount: 1, isPublic: pub, collaborative: false,
});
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
const titles = async () => {
  const r = await compareWithFriend(A, B, { kind: "library" });
  if (!r.ok) throw new Error(r.error);
  return r.onlyTheirs.songs.map((s) => s.title).sort();
};

type Listed = ReturnType<typeof row>;
/** A Spotify whose playlists never change during the scan; counts the reads. */
function spotify(list: Listed[], tracks: Record<string, Track[]>, reads: string[] = []) {
  return {
    me: async () => ({ id: "me-B" }),
    myPlaylistsAll: async () => list.map((p) => ({ ...p, public: p.isPublic })),
    savedTracksHead: async () => ({ total: 0, topAddedAt: null }),
    savedTracksPage: async () => ({ tracks: [], total: 0, topAddedAt: null, next: null }),
    playlist: async (id: string) => ({ ...list.find((p) => p.id === id), public: true }),
    playlistTracks: async (id: string) => (reads.push(`items ${id}`), tracks[id]),
    playlistSnapshot: async (id: string) => (reads.push(`snapshot ${id}`), list.find((p) => p.id === id)?.snapshot ?? null),
  } as unknown as Parameters<typeof syncLibrary>[0];
}

beforeEach(async () => {
  run++;
  useUserFiles();
  race.hook = null;
  vi.stubEnv("SIGNUPS", "invite");
  vi.stubEnv("FRIENDS_LINKING", "on");
  vi.stubEnv("AUTH_SECRET", "lane-72742-review-secret-0123456789");
  for (const u of [A, B]) await nameDb(u, DB(u));
  const a = forUserAt(A, DB(A));
  await a.storePlaylists([{ ...row("pa", "pa-1", "me-A") }], "me-A");
  await a.storePlaylistTracks("pa", [Y], "pa-1");
  await setFriendCode(B, "code-b", "Bee", NOW + 3_600_000, NOW);
  expect(await redeemFriendCode(A, "code-b", "Ay", "1234", NOW)).toMatchObject({ ok: true });
  expect(await acceptFriend(B, A, "1234", NOW)).toBe("linked");
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe("plsnap", () => {
  it("control: a complete scan of an unchanged public playlist serves it", async () => {
    expect(await syncLibrary(spotify([row("own", "v2")], { own: [X] }), b(), undefined, { meId: "me-B" })).toBe(true);
    expect(await titles()).toEqual(["X"]);
  });

  it("F1a a re-read of the same tracks at the same snapshot keeps the confirmed plsnap (tracks route after a stale tab)", async () => {
    await syncLibrary(spotify([row("own", "v2")], { own: [X] }), b(), undefined, { meId: "me-B" });
    // The tracks route: the client sent an older snapshot, so it re-pages and stores header v2.
    await b().storePlaylistTracks("own", [X], "v2");
    expect(await b().getPlaylistSnapshot("own")).toBe("v2");
    expect(await titles()).toEqual(["X"]);
  });

  it("F1b cleaning a public playlist does not hide it from friends", async () => {
    const sp = spotify([row("own", "v2")], { own: [X] });
    const ctx = { targetId: "own", name: "Cleaned: own", cleanedId: "cl", backupId: null, backup: false, backupName: "bk", kept: [X], removed: [] };
    await reconcileClean(sp, b(), ctx as unknown as Parameters<typeof reconcileClean>[2]);
    expect(await titles()).toEqual(["X"]);
  });

  it("F2 a followed public playlist, opened twice with a scan between, keeps a snapshot, so the second visit does not re-page it", async () => {
    const list = [row("own", "v2"), row("fol", "f1", "someone-else")];
    const reads: string[] = [];
    const sp = spotify(list, { own: [X], fol: [Y] }, reads);
    await syncLibrary(sp, b(), undefined, { meId: "me-B" });
    for (let visit = 0; visit < 3; visit++) {
      // As loadColdTracks and the tracks route store: header, then tracks.
      await b().storePlaylistTracks("fol", [Y], "f1");
      await syncLibrary(sp, b(), undefined, { meId: "me-B" });
    }
    expect(reads.filter((r) => r.endsWith("fol"))).toEqual([]); // no scan reads or confirms it
    expect(await b().getPlaylistSnapshot("fol")).toBe("f1");
  });

  it("F5 a writer that commits between another's diff read and its batch leaves no rows under the confirmed snapshot", async () => {
    await b().storePlaylists([row("own", "v1", "me-B", false)], "me-B");
    await b().storePlaylistTracks("own", [X], "v0");
    // A slow page write of the private era's v1 [X, SECRET] commits while the scan of v2 [X]
    // (SECRET removed, then made public) is between its diff read and its batch.
    race.hook = async () => void (await b().storePlaylistTracks("own", [X, SECRET], "v1"));
    const sp = spotify([row("own", "v2")], { own: [X] });
    await syncLibrary(sp, b(), undefined, { meId: "me-B" });
    await syncLibrary(sp, b(), undefined, { meId: "me-B" }); // the next scan does not repair it
    expect(await titles()).toEqual(["X"]);
  });
});

describe("the confirm read and the tick's kill", () => {
  it("F4 a slow confirm read never carries a cut-window scan past the function's 60 s", async () => {
    let clock = Date.now();
    const start = clock;
    vi.spyOn(Date, "now").mockImplementation(() => clock);
    const sp = spotify([row("own", "v2")], { own: [X] }) as unknown as Record<string, unknown>;
    // The items read ends 49 s into the tick (deadline 20 s, allowed to page to 50 s).
    sp.playlistTracks = async () => ((clock = start + 49_000), [X]);
    // The patient client on a hanging GET: 4 sends of 10 s and 0.5 + 1 + 1.5 s between them.
    sp.playlistSnapshot = async () => {
      clock += 43_000;
      throw new TypeError("fetch failed");
    };
    let storedAt = 0;
    const store = b();
    const spied = { ...store, storePlaylistTracks: async (...a: Parameters<typeof store.storePlaylistTracks>) => ((storedAt = clock - start), store.storePlaylistTracks(...a)) };
    await syncLibrary(sp as unknown as Parameters<typeof syncLibrary>[0], spied, undefined, { meId: "me-B", deadline: start + 20_000 });
    expect(storedAt).toBeGreaterThan(0);
    expect(storedAt).toBeLessThan(60_000);
  });
});

describe("the held-song clock", () => {
  const song = { uri: Y.uri, title: "Y", artist: "Art" };

  it("F3 a pause split by an off write still leaves min(a day, the pause) to go (FRIENDS.md §6 step 4, (3))", async () => {
    const t0 = Date.now();
    expect(await queueForFriend(A, B, song)).toMatchObject({ ok: true });
    const stop = t0 + 7 * DAY - 60 * MIN;
    await live(stop); // then no ping for 10 days: 50 minutes of the 7 days left
    const off = stop + 10 * DAY;
    await stampFriendsLinking(false, off);
    const r = off + 6 * MIN;
    await stampFriendsLinking(true, r);
    await live(r + 2 * 60 * MIN);
    expect((await friendSweeps(r + 2 * 60 * MIN)).expired).toBe(0);
  });

  it("F3 control: the same pause with no off write in it gives the day", async () => {
    const t0 = Date.now();
    await queueForFriend(A, B, song);
    const stop = t0 + 7 * DAY - 60 * MIN;
    await live(stop);
    const r = stop + 10 * DAY + 6 * MIN;
    await stampFriendsLinking(true, r);
    await live(r + 2 * 60 * MIN);
    expect((await friendSweeps(r + 2 * 60 * MIN)).expired).toBe(0);
  });

  it("F6 days under SIGNUPS=owner, when nothing is delivered, do not count against the 7", async () => {
    const t0 = Date.now();
    await queueForFriend(A, B, song);
    vi.stubEnv("SIGNUPS", "owner");
    // Vercel's route stamps by FRIENDS_LINKING alone (tick-deps.ts), every minute; a refresh of a live
    // stamp moves no clock, so 8 days of pings leave the state of the last two.
    await live(t0 + 8 * DAY - 2 * MIN);
    await stampFriendsLinking(true, t0 + 8 * DAY);
    vi.stubEnv("SIGNUPS", "invite");
    expect((await friendSweeps(t0 + 8 * DAY + MIN)).expired).toBe(0);
  });
});
