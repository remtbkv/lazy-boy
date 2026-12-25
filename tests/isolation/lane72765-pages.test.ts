// Lane 72765 (review of 667de330): a friend's library compare read in pages of 5,000. Synthetic rows only.
import { createClient } from "@libsql/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// `hook` runs once, after the first page of the friend's songs.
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

import { acceptFriend, redeemFriendCode, setFriendCode } from "@/lib/app-db";
import { forUserAt } from "@/lib/db";
import { friendDiffUris } from "@/lib/friends/cross";
import { A, B, nameDb, useUserFiles } from "./user-dbs";

let run = 0;
const DB = (u: string) => `lb-65p-${u}-${run}`;
const b = () => forUserAt(B, DB(B));
const row = (id: string, snapshot: string, isPublic = true) => ({ id, snapshot, name: id, ownerId: "me-B", image: null, trackCount: 1, isPublic, collaborative: false });
const sql = async (...stmts: string[]) => {
  const c = createClient({ url: (process.env.STORE_URL_TEMPLATE as string).replace("{db}", DB(B)) });
  try {
    return await c.batch(stmts, "write");
  } finally {
    c.close();
  }
};
const songs = async () => (await b().getFriendVisibleTracks()).map((t) => t.id);
const fill = async (id: string, count: number) => {
  await b().storePlaylistTracks(id, [], `${id}1`, { confirmed: true });
  const n = `WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < ${count - 1})`;
  await sql(
    `INSERT INTO tracks (id, name, artist, uri) ${n} SELECT '${id}' || i, '${id}n' || i, 'Art', 'u${id}' || i FROM n`,
    `INSERT INTO playlist_tracks (playlist_id, position, track_id) ${n} SELECT '${id}', i, '${id}' || i FROM n`,
  );
};

beforeEach(async () => {
  run++;
  Object.assign(race, { hook: null, pages: 0 });
  useUserFiles();
  vi.stubEnv("SIGNUPS", "invite");
  vi.stubEnv("FRIENDS_LINKING", "on");
  vi.stubEnv("AUTH_SECRET", "lane-72765-secret-0123456789abcdef");
  for (const u of [A, B]) await nameDb(u, DB(u));
  await forUserAt(A, DB(A)).storePlaylists([], "me-A");
  await setFriendCode(B, "code-b", "Bee", Date.now() + 3_600_000, Date.now());
  await redeemFriendCode(A, "code-b", "Ay", "1234", Date.now());
  expect(await acceptFriend(B, A, "1234", Date.now())).toBe("linked");
});
afterEach(() => vi.unstubAllEnvs());

describe("a store landing between two pages", () => {
  it("F1: a playlist private by the read's last page is not in the friend's answer", async () => {
    await b().storePlaylists([row("a", "a1"), row("z", "z1")], "me-B");
    await fill("a", 1000);
    await fill("z", 6000);
    await b().setLibrarySyncedAt();
    race.hook = () => b().storePlaylists([row("a", "a1", false), row("z", "z1")], "me-B");
    const r = await friendDiffUris(A, B, { kind: "library" }, "onlyTheirs");
    expect(race.pages).toBe(2); // the second page's own check already refused `a`
    expect(r.ok && r.uris.filter((u) => u.startsWith("ua")).length).toBe(0);
  });

  it("F3: the owner removes the first song: every other song is still served", async () => {
    await b().storePlaylists([row("a", "a1")], "me-B");
    await fill("a", 6000);
    race.hook = () => b().removeCachedPlaylistTrack("a", "ua0");
    const got = new Set(await songs());
    expect(Array.from({ length: 5999 }, (_, i) => `a${i + 1}`).filter((id) => !got.has(id))).toEqual([]);
  });

  it("control: exactly 5,000 and 10,000 songs, each once", async () => {
    await b().storePlaylists([row("a", "a1"), row("z", "z1")], "me-B");
    await fill("a", 5000);
    expect(await songs()).toHaveLength(5000);
    await fill("z", 5000);
    const got = await songs();
    expect(got).toHaveLength(10_000);
    expect(new Set(got).size).toBe(10_000);
  });

  it("control: a private era's song stored between pages is not served", async () => {
    await b().storePlaylists([row("a", "a1")], "me-B");
    await fill("a", 6000);
    race.hook = async () => {
      await b().storePlaylists([row("a", "a2", false)], "me-B");
      await sql("INSERT INTO tracks (id, name, artist, uri) VALUES ('secret','secret','Art','usecret')", "INSERT INTO playlist_tracks (playlist_id, position, track_id) VALUES ('a', 6000, 'secret')", "UPDATE meta SET value = 'a2' WHERE key = 'plsnap:a'");
    };
    expect(await songs()).not.toContain("secret");
  });

  it("control: the walk stays on the (playlist_id, position) key, with ANALYZE's figures too", async () => {
    await b().storePlaylists([row("a", "a1")], "me-B");
    await fill("a", 6000);
    const q = "EXPLAIN QUERY PLAN SELECT pt.track_id FROM json_each('{\"a\":1}') s CROSS JOIN playlists p ON p.id = s.key CROSS JOIN playlist_tracks pt ON pt.playlist_id = p.id AND pt.position >= COALESCE(json_extract('{}', '$.\"' || p.id || '\"'), 0) LIMIT 5000";
    const c = createClient({ url: (process.env.STORE_URL_TEMPLATE as string).replace("{db}", DB(B)) });
    const plan = async () => (await c.execute(q)).rows.map((r) => String(r.detail)).join("; ");
    const bare = await plan();
    await c.execute("ANALYZE");
    const analyzed = await plan();
    c.close();
    expect(bare).toContain("sqlite_autoindex_playlist_tracks_1");
    expect(analyzed).toContain("sqlite_autoindex_playlist_tracks_1");
  });
});
