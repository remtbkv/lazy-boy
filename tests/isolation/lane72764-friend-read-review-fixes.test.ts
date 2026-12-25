// Lane 72764 (fixes for review 72761 of 72751): a friend's songs in pages, each with its own check, and
// stored tracks a scan could not read again. docs/FRIENDS.md §3. Synthetic rows only.
import { createClient } from "@libsql/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// `hook` runs once, after the first page of a friend's songs.
const race = vi.hoisted(() => ({ hook: null as null | (() => Promise<void>), pages: 0 }));
vi.mock("@libsql/client", async (orig) => {
  const real = await orig<typeof import("@libsql/client")>();
  return {
    ...real,
    createClient: (cfg: Parameters<typeof real.createClient>[0]) => {
      const c = real.createClient(cfg);
      const execute = c.execute.bind(c) as (s: unknown) => Promise<unknown>;
      return Object.assign(c, {
        execute: async (s: unknown) => {
          const out = await execute(s);
          const q = typeof s === "string" ? s : (s as { sql: string }).sql;
          if (q.includes("public_snaps") && q.includes("playlist_tracks pt")) {
            race.pages++;
            const h = race.hook;
            race.hook = null;
            await h?.();
          }
          return out;
        },
      });
    },
  };
});
vi.mock("@/lib/auth", () => ({ freshStoredAccessToken: async () => null }));

import { forUserAt } from "@/lib/db";
import { DeadlineError, SpotifyError } from "@/lib/spotify";
import type { Track } from "@/lib/spotify/types";
import { syncLibrary } from "@/lib/sync/library";
import { B, nameDb, useUserFiles } from "./user-dbs";

let run = 0;
const DB = () => `lb-p-${run}`;
const b = () => forUserAt(B, DB());
const tr = (id: string): Track => ({ id, title: id, artist: "Art", uri: `spotify:track:${id}`, album: "al", albumImage: null });
const [X, Z, SECRET] = ["x", "z", "secret"].map(tr);
const row = (id: string, snapshot: string, isPublic = true) => ({ id, snapshot, name: id, ownerId: "me-B", image: null, trackCount: 1, isPublic, collaborative: false });
const seen = async () => (await b().getFriendVisibleTracks()).map((t) => t.id);
const MIN = 60_000;
const pass = (ms: number) => vi.setSystemTime(Date.now() + ms);
const sql = async (...stmts: string[]) => {
  const c = createClient({ url: (process.env.STORE_URL_TEMPLATE as string).replace("{db}", DB()) });
  try {
    await c.batch(stmts, "write");
  } finally {
    c.close();
  }
};

beforeEach(async () => {
  run++;
  Object.assign(race, { hook: null, pages: 0 });
  useUserFiles();
  await nameDb(B, DB());
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe("a friend's songs in pages of 5,000", () => {
  // Three playlists of 4,000, listed c, a, b; their rows inserted last position first.
  beforeEach(async () => {
    await b().storePlaylists(["c", "a", "b"].map((id) => row(id, `${id}1`)), "me-B");
    for (const id of ["c", "a", "b"]) await b().storePlaylistTracks(id, [], `${id}1`, { confirmed: true });
    const n = "WITH RECURSIVE n(i) AS (SELECT 3999 UNION ALL SELECT i - 1 FROM n WHERE i > 0)";
    for (const id of ["b", "c", "a"]) {
      await sql(
        `INSERT INTO tracks (id, name, artist, uri) ${n} SELECT '${id}' || i, 'n' || i, 'Art', 'u' || i FROM n`,
        `INSERT INTO playlist_tracks (playlist_id, position, track_id) ${n} SELECT '${id}', i, '${id}' || i FROM n`,
      );
    }
  });
  const songs = (...ids: string[]) => ids.flatMap((id) => Array.from({ length: 4000 }, (_, i) => id + i));

  it("every song once, in list then playlist order", async () => {
    expect(await seen()).toEqual(songs("c", "a", "b"));
    expect(race.pages).toBe(3);
  });

  it("a playlist hidden between two pages gives nothing, its songs on the first page included (lane 72766)", async () => {
    race.hook = () => b().storePlaylists([row("c", "c1"), row("a", "a2", false), row("b", "b1")], "me-B");
    const got = await seen();
    expect(got.filter((id) => id.startsWith("a"))).toEqual([]); // 1,000 of them were on the first page
    expect(got.filter((id) => !id.startsWith("a"))).toEqual(songs("c", "b"));
  });

  it("a list stored in a new order between two pages loses and repeats nothing", async () => {
    race.hook = () => b().storePlaylists([row("b", "b1"), row("a", "a1"), row("c", "c1")], "me-B");
    const got = await seen();
    expect(got).toHaveLength(12_000);
    expect(new Set(got)).toEqual(new Set(songs("a", "b", "c")));
  });

  // Lane 72766.
  it("songs removed from finished and unfinished playlists between pages cost no other song, and none repeats", async () => {
    // First position first, as the app stores them: the renumbering after a removal needs that order.
    await sql(
      "CREATE TABLE asc_rows AS SELECT playlist_id, position, track_id FROM playlist_tracks",
      "DELETE FROM playlist_tracks",
      "INSERT INTO playlist_tracks (playlist_id, position, track_id) SELECT playlist_id, position, track_id FROM asc_rows ORDER BY playlist_id, position",
      "DROP TABLE asc_rows",
    );
    race.hook = async () => {
      for (const id of ["a", "b", "c"]) {
        await b().removeCachedPlaylistTrack(id, "u0", 0);
      }
    };
    const got = await seen();
    expect(new Set(got).size).toBe(got.length);
    const has = new Set(got);
    expect(songs("a", "b", "c").filter((id) => !/^[abc]0$/.test(id) && !has.has(id))).toEqual([]);
    expect(got.length).toBeGreaterThanOrEqual(11_997);
  });

  it("private when one page is read and public again by the next: read again, whole", async () => {
    const list = (pub: boolean) => b().storePlaylists(["c", "a", "b"].map((id) => row(id, `${id}1`, id !== "c" || pub)), "me-B", { listedAt: new Date(Date.now() + 5 * MIN).toISOString() });
    race.hook = async () => {
      await list(false);
      race.hook = () => list(true);
    };
    expect(await seen()).toEqual(songs("c", "a", "b"));
  });

  it("a playlist rewritten after every page ends in a refusal, not an endless read", async () => {
    const touch = async () => {
      for (const id of ["a", "b", "c"]) await sql(`UPDATE meta SET value = value || 'x' WHERE key = 'pltracks_at:${id}'`);
      race.hook = touch;
    };
    race.hook = touch;
    await sql("DELETE FROM playlist_tracks WHERE playlist_id <> 'a'", "UPDATE playlist_tracks SET playlist_id = 'b' WHERE playlist_id = 'a'");
    await sql("INSERT INTO playlist_tracks (playlist_id, position, track_id) SELECT 'b', position + 4000, track_id FROM playlist_tracks");
    await expect(seen()).rejects.toThrow("kept changing");
    expect(race.pages).toBeLessThan(10);
  });
});

describe("a visit's tracks stored in the minute before a scan's list read", () => {
  const calls: string[] = [];
  type Answers = { tracks: () => Track[]; snapshot?: () => string; list?: string };
  const scan = (a: Answers, opts: { deadline?: number } = {}) =>
    syncLibrary(
      {
        me: async () => ({ id: "me-B" }),
        myPlaylistsAll: async () => [{ ...row("own", a.list ?? "v2"), public: true }],
        savedTracksHead: async () => ({ total: 0, topAddedAt: null }),
        savedTracksPage: async () => ({ tracks: [], total: 0, topAddedAt: null, next: null }),
        playlistTracks: async () => (calls.push("tracks"), a.tracks()),
        playlistSnapshot: async () => (calls.push("confirm"), (a.snapshot ?? (() => "v2"))()),
      } as unknown as Parameters<typeof syncLibrary>[0],
      b(),
      undefined,
      { meId: "me-B", ...opts },
    );
  const bad = () => {
    throw new SpotifyError(502, "bad gateway");
  };
  const visit = (tracks: Track[]) => b().storePlaylistTracks("own", tracks, "v2");
  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    await scan({ tracks: () => [X], snapshot: () => "v1", list: "v1" });
    expect(await seen()).toEqual(["x"]);
    pass(30 * MIN);
    calls.length = 0;
  });

  it("the playlist changed since (private, a song added): the failed re-read serves nothing, then or later", async () => {
    await visit([X, SECRET]);
    await scan({ tracks: bad, snapshot: () => "v3" });
    expect(calls).toEqual(["tracks", "confirm"]);
    expect(await seen()).toEqual([]);
    pass(30 * MIN);
    await scan({ tracks: bad, snapshot: () => "v3", list: "v3" });
    expect(await seen()).toEqual([]);
  });

  it("the confirm fails too: hidden for that scan only, and the next list vouches with no read", async () => {
    await visit([X, Z]);
    await scan({ tracks: bad, snapshot: bad });
    expect(await seen()).toEqual([]);
    pass(15 * MIN);
    await visit([X, Z]); // the owner opens the page again: the mark stays
    pass(15 * MIN);
    calls.length = 0;
    await scan({ tracks: bad, snapshot: bad });
    expect(calls).toEqual([]);
    expect(await seen()).toEqual(["x", "z"]);
  });

  it("a 429 on the re-read stops the scan; the next list vouches", async () => {
    await visit([X, Z]);
    const limited = () => {
      throw new SpotifyError(429, "slow down");
    };
    await expect(scan({ tracks: limited })).rejects.toThrow();
    pass(30 * MIN);
    await scan({ tracks: limited });
    expect(await seen()).toEqual(["x", "z"]);
  });

  it("a re-read cut at its stop leaves time for the confirm, and a scan late from the start still asks", async () => {
    await visit([X, Z]);
    const start = Date.now();
    const cut = () => {
      vi.setSystemTime(start + 45_000); // the read's stop: the deadline, 30 s, less 5
      throw new DeadlineError("own");
    };
    await scan({ tracks: cut }, { deadline: start + 20_000 });
    expect(calls).toEqual(["tracks", "confirm"]);
    expect(await seen()).toEqual(["x", "z"]);

    pass(30 * MIN);
    await b().storePlaylistTracks("own", [X], "v4");
    calls.length = 0;
    await scan({ tracks: cut, snapshot: () => "v4", list: "v4" }, { deadline: Date.now() });
    expect(calls).toEqual(["confirm"]);
    expect(await seen()).toEqual(["x"]);
  });

  // Lane 72766: a visit or a scan's own store at a snapshot already listed is marked, not deleted.
  const plsnap = async () => (await b().getPlaylistSnapshots()).get("own") ?? null;
  it("a visit after the list: marked, and a list at another snapshot never serves its songs", async () => {
    await scan({ tracks: bad });
    pass(10 * MIN);
    await visit([X, SECRET]); // made private after the visit's header read; the tracks read saw the added song
    expect(await plsnap()).toBe("?v2");
    expect(await seen()).toEqual([]);
    pass(30 * MIN);
    await scan({ tracks: bad, snapshot: () => "v3", list: "v3" });
    expect(await seen()).toEqual([]);
  });

  it("a visit after the list with no snapshot, or over another writer's rows, still drops it", async () => {
    await scan({ tracks: bad });
    await visit([X, Z]);
    expect(await plsnap()).toBe("?v2");
    await b().storePlaylistTracks("own", [X]);
    expect(await plsnap()).toBeNull();
  });

  it("a scan whose snapshot re-read answers another snapshot drops it; one whose re-read fails marks it", async () => {
    await scan({ tracks: () => [X, SECRET], snapshot: () => "v3" });
    expect(await plsnap()).toBeNull();
    pass(30 * MIN);
    await scan({ tracks: () => [X, Z], snapshot: bad });
    expect(await plsnap()).toBe("?v2");
    expect(await seen()).toEqual([]);
    pass(30 * MIN);
    calls.length = 0;
    await scan({ tracks: bad, snapshot: bad });
    expect(calls).toEqual([]);
    expect(await seen()).toEqual(["x", "z"]);
  });

  it.each([429, 401])("a %i on the waiting tracks' snapshot call ends the calls, not the scan", async (status) => {
    await visit([X, Z]);
    const before = await b().getFriendScanAt();
    const refused = () => {
      throw new SpotifyError(status, "no");
    };
    const cut = () => {
      throw new DeadlineError("own");
    };
    expect(await scan({ tracks: cut, snapshot: refused })).toBe(false);
    expect((await b().getFriendScanAt())! > before!).toBe(true);
    expect(await seen()).toEqual([]);
  });

  it("tracks stored again during the confirm are not vouched for by it", async () => {
    await visit([X]);
    await b().storePlaylists([row("own", "v2")], "me-B", { listedAt: new Date().toISOString() });
    const stamp = await b().getUnvouchedStamp("own", "v2");
    await visit([X, SECRET]);
    expect(await b().vouchPlaylistTracks("own", "v2", stamp!)).toBe(false);
    expect(await seen()).toEqual([]);
  });
});
