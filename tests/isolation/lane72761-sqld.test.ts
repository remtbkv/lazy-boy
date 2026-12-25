// Lane 72761 (review of 72751): the friend reads against a real local sqld (default limits: 10 MB an
// answer). Synthetic rows only. Skipped where ~/.turso/sqld is not installed. The review ran it beside the
// merge base aca4a0af; lane 72764 kept that side's figures as numbers here and made the libraries larger.
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { createClient } from "@libsql/client";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
vi.mock("@/lib/auth", () => ({ freshStoredAccessToken: async () => null }));

const NOW = Date.now();
const PER = 200; // songs a playlist
const MAX = 300; // playlists in the store
const SQLD = path.join(homedir(), ".turso/sqld");
let proc: ChildProcess;
let dir = "";
let base = "";
let rows = 0;
let sent = 0;
let largest = 0;
const realFetch = globalThis.fetch;

const freePort = () =>
  new Promise<number>((res) => {
    const s = createServer().listen(0, "127.0.0.1", () => {
      const p = (s.address() as { port: number }).port;
      s.close(() => res(p));
    });
  });
type M = {
  A: never; B: never;
  db: typeof import("@/lib/db");
  cross: typeof import("@/lib/friends/cross");
};
let m: M;
const raw = () => createClient({ url: base });

beforeAll(async () => {
  if (!existsSync(SQLD)) return;
  dir = mkdtempSync(path.join(tmpdir(), "lb-sqld-"));
  const port = await freePort();
  base = `http://127.0.0.1:${port}`;
  proc = spawn(SQLD, ["--db-path", path.join(dir, "d.sqld"), "--http-listen-addr", `127.0.0.1:${port}`], { stdio: "ignore" });
  for (let i = 0; i < 100; i++) {
    if (await realFetch(`${base}/health`).then((r) => r.ok, () => false)) break;
    await new Promise((r) => setTimeout(r, 100));
  }
  // Every rows_read sqld bills, summed; the answer goes on untouched.
  globalThis.fetch = (async (...a: Parameters<typeof fetch>) => {
    const r = await realFetch(...a);
    const url = String(a[0] instanceof Request ? a[0].url : a[0]);
    if (url.startsWith(base)) {
      const t = await r.clone().text();
      sent++;
      largest = Math.max(largest, t.length);
      for (const x of t.matchAll(/"rows_read":(\d+)/g)) rows += Number(x[1]);
    }
    return r;
  }) as typeof fetch;

  const users = await import("./user-dbs");
  users.useUserFiles();
  vi.stubEnv("SIGNUPS", "invite");
  vi.stubEnv("FRIENDS_LINKING", "on");
  vi.stubEnv("AUTH_SECRET", "lane-72761-secret-0123456789abcdef");
  // B's database is provisioned as a file by production code, then its schema and meta copied to sqld.
  const db = await import("@/lib/db");
  await db.forUserAt(users.B, "seed-b").storePlaylists([], "me-B");
  const f = createClient({ url: (process.env.STORE_URL_TEMPLATE as string).replace("{db}", "seed-b") });
  const c = raw();
  const schema = await f.execute("SELECT sql FROM sqlite_master WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%' ORDER BY type = 'table' DESC");
  await c.batch(schema.rows.map((r) => String(r.sql)), "write");
  const meta = await f.execute("SELECT key, value FROM meta");
  await c.batch(meta.rows.map((r) => ({ sql: "INSERT INTO meta VALUES (?, ?)", args: [r.key as string, r.value as string] })), "write");
  f.close();
  // Spotify-sized fields: a 22-character id, a 36-character uri, a 64-character cover link.
  const n = (k: number) => `WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < ${k - 1})`;
  await c.batch(
    [
      `INSERT INTO playlists (id, name, owner_id, image, track_count, position, is_public, is_collab)
         ${n(MAX)} SELECT printf('p%021d', i), 'Playlist ' || i, 'me-B', NULL, ${PER}, i, 1, 0 FROM n`,
      `INSERT INTO tracks (id, name, artist, uri, album, album_image, duration_ms)
         ${n(MAX * PER)} SELECT printf('t%021d', i), printf('Song title %09d', i), printf('Artist %08d', i),
           printf('spotify:track:t%021d', i), printf('Album name %09d', i),
           printf('https://i.scdn.co/image/ab67616d0000b273%024d', i), 200000 + i FROM n`,
      `INSERT INTO playlist_tracks (playlist_id, position, track_id, added_at)
         ${n(MAX * PER)} SELECT printf('p%021d', i / ${PER}), i % ${PER}, printf('t%021d', i), '2026-01-01T00:00:00Z' FROM n`,
      `INSERT INTO meta (key, value) SELECT 'plsnap:' || id, 'snap-' || id FROM playlists`,
      `INSERT INTO meta (key, value) SELECT 'pltracks_at:' || id, '2026-01-01T00:00:00.000Z x' FROM playlists`,
    ],
    "write",
  );
  c.close();
  vi.stubEnv("TURSO_DATABASE_URL", base);
  vi.resetModules(); // db.ts reads the url at import
  delete (globalThis as { __lbUserClients?: unknown }).__lbUserClients;
  const app = await import("@/lib/app-db");
  const u2 = await import("./user-dbs");
  const [A, B] = [u2.A, u2.B];
  await u2.nameDb(A, "user-a");
  await u2.nameDb(B, "lazyboy"); // the one name that opens TURSO_DATABASE_URL
  const db2 = await import("@/lib/db");
  await db2.forUserAt(A, "user-a").storePlaylists([], "me-A");
  await app.setFriendCode(B, "code-b", "Bee", NOW + 3_600_000, NOW);
  await app.redeemFriendCode(A, "code-b", "Ay", "1234", NOW);
  expect(await app.acceptFriend(B, A, "1234", NOW)).toBe("linked");
  m = {
    A: A as never, B: B as never, db: db2,
    cross: await import("@/lib/friends/cross"),
  };
  await db2.forUserAt(B, "lazyboy").setLibrarySyncedAt();
});
afterAll(() => {
  globalThis.fetch = realFetch;
  proc?.kill(); // the pid this file launched
  if (dir) rmSync(dir, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

/** The first `k` playlists are the friend-visible ones. */
const visible = async (k: number) => {
  const c = raw();
  await c.execute({
    sql: `INSERT INTO meta (key, value) SELECT 'public_snaps', json_group_object(id, 'snap-' || id) FROM (SELECT id FROM playlists WHERE position < ?)
          WHERE true ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    args: [k],
  });
  c.close();
};
const cost = async <T,>(f: () => Promise<T>) => {
  rows = sent = largest = 0;
  const out = await f();
  return { out, rows, sent, largest };
};

describe.skipIf(!existsSync(SQLD))("on a local sqld", () => {
  // One statement for every song failed past 20,000 (RESPONSE_TOO_LARGE); the base served 30,000.
  it.each([100, 150, 250, 300])("a library compare with a friend with %i public playlists of 200 songs", async (k) => {
    await visible(k);
    const t0 = Date.now();
    const r = await cost(() => m.cross.compareWithFriend(m.A, m.B, { kind: "library" }));
    console.log(JSON.stringify({ songs: k * PER, rows: r.rows, statements: r.sent, largest: r.largest, ms: Date.now() - t0 }));
    expect(r.out.ok ? r.out.onlyTheirs.count : r.out.error).toBe(k * PER);
    expect(r.largest).toBeLessThan(5_000_000);
    // Two rows a song (the base's cost too), and each page of 5,000 checks every playlist again: 7 rows
    // (4 before lane 72766, whose pages also answer which playlists are visible and their rows' stamp).
    const pages = Math.floor((k * PER) / 5_000) + 1;
    expect(r.rows).toBeLessThan(k * PER * 2 + pages * (k * 7 + 10));
  }, 60_000);

  it("a scan's list store reads no more than a few rows over the 402 it did before lane 72751", async () => {
    // 200 playlists, as the review measured: 604 unchanged, 605 with one moved, 1,004 all new.
    const c = raw();
    await c.execute("DELETE FROM playlists WHERE position >= 200");
    c.close();
    const list = Array.from({ length: 200 }, (_, i) => {
      const id = `p${String(i).padStart(21, "0")}`;
      return { id, name: `Playlist ${i}`, ownerId: "me-B", image: null, trackCount: PER, isPublic: true, collaborative: false, snapshot: `snap-${id}` };
    });
    const listedAt = new Date().toISOString();
    const s = m.db.forUserAt(m.B, "lazyboy");
    await visible(200);
    await s.storePlaylists(list, "me-B", { listedAt });
    const unchanged = (await cost(() => s.storePlaylists(list, "me-B", { listedAt }))).rows;
    const moved = (await cost(() => s.storePlaylists([{ ...list[0], snapshot: "moved" }, ...list.slice(1)], "me-B", { listedAt }))).rows;
    await visible(0);
    const allNew = (await cost(() => s.storePlaylists(list, "me-B", { listedAt }))).rows;
    console.log(JSON.stringify({ listStore: { unchanged, moved, allNew } }));
    expect(unchanged).toBeLessThan(412);
    expect(moved).toBeLessThan(412);
    expect(allNew).toBeLessThan(1_020);
  }, 60_000);

  // docs/FRIENDS.md §4's table: 180 playlists, 110 owned, 40 of them public, 85 songs each.
  it("rows each friend read costs", async () => {
    const c = raw();
    await c.batch(
      [
        "DELETE FROM playlists WHERE position >= 180",
        "DELETE FROM playlist_tracks WHERE position >= 85 OR playlist_id NOT IN (SELECT id FROM playlists)",
        "DELETE FROM meta WHERE (key LIKE 'plsnap:%' AND substr(key, 8) NOT IN (SELECT id FROM playlists WHERE position < 110)) OR (key LIKE 'pltracks_at:%' AND substr(key, 13) NOT IN (SELECT id FROM playlists WHERE position < 110))",
        "UPDATE playlists SET owner_id = 'someone' WHERE position >= 110",
        "UPDATE playlists SET is_public = 0 WHERE position >= 40",
      ],
      "write",
    );
    c.close();
    await visible(40);
    const s = m.db.forUserAt(m.B, "lazyboy");
    const lib = await cost(() => s.getFriendVisibleTracks());
    const pick = await cost(() => s.getFriendVisiblePlaylists());
    const one = await cost(() => s.getFriendVisiblePlaylistTracks(`p${"0".padStart(21, "0")}`));
    console.log(JSON.stringify({ library: lib.rows, picker: pick.rows, onePlaylist: pick.rows + one.rows }));
    expect(lib.out.length).toBe(3_400);
    expect(lib.sent).toBe(1);
    expect(lib.rows).toBeLessThan(7_100);
    expect(pick.rows).toBeLessThan(130);
    expect(pick.rows + one.rows).toBeLessThan(310);
  }, 60_000);
});
