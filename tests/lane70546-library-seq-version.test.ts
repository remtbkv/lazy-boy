// Lane 70546, finding 70490-3 (review 70490): the library payload's version is `meta.library_seq`
// (db.ts getLibraryIndexVersion), and the library route's ETag and the `library-index` cache key
// carry it. Nothing pinned that: `return "0";` in getLibraryIndexVersion passed every test file
// that names the library index, and under it a playlist change leaves the ETag and the cache key
// as they were until the day bucket rolls, so the browser keeps answering 304 with the old library.
// Known answers over the throwaway per-user SQLite files (tests/isolation/user-dbs.ts): each case
// gets its own database seeded the same way with library_seq pinned to 20, so the cases share no
// state and run in any order. A structural storePlaylists (a playlist added) must move the
// version to "21" and the ETag with it; a play of a track already in the library must move neither.
import { createClient } from "@libsql/client";
import { beforeAll, describe, expect, it, vi } from "vitest";
import type { Uid } from "@/lib/identity";

vi.mock("next/cache", async () => await import("./stubs/next-cache-faithful"));

// The database the route's forUser() opens: each case names its own.
const who = vi.hoisted(() => ({ db: "" }));
vi.mock("@/lib/require-user", () => ({
  requireRouteUser: async () => ({ uid: "aaaaaaaaaaaa", admin: false }),
}));
vi.mock("@/lib/db", async (orig) => {
  const real = await orig<typeof import("@/lib/db")>();
  return { ...real, forUser: (uid: Uid) => real.forUserAt(uid, who.db) };
});

import { __cache } from "./stubs/next-cache-faithful";
import { forUserAt, LIBRARY_INDEX_SHAPE, type UserStore } from "@/lib/db";
import { GET } from "@/app/api/search/library/route";
import { A, playlistOf, playOf, seedUser, useUserFiles } from "./isolation/user-dbs";

const PLAY_DB = "lib-play";
const BUMP_DB = "lib-bump";
const NEW_PLAYLIST = "A-only-playlist-added";

async function pinLibrarySeq(db: string): Promise<void> {
  const c = createClient({ url: (process.env.STORE_URL_TEMPLATE as string).replaceAll("{db}", db) });
  await c.execute("UPDATE meta SET value = '20' WHERE key = 'library_seq'");
  c.close();
}

/** The ETag the route must send for this database at this version, today (route.ts). */
async function expectedTag(s: UserStore, version: string): Promise<string> {
  const day = new Date().toISOString().slice(0, 10);
  return `"lib-${LIBRARY_INDEX_SHAPE}-${A}-${await s.storeEpoch()}-${version}-${day}"`;
}

async function route(db: string, ifNoneMatch?: string): Promise<Response> {
  who.db = db;
  const headers: Record<string, string> = ifNoneMatch ? { "If-None-Match": ifNoneMatch } : {};
  return GET(new Request("http://127.0.0.1:3000/api/search/library", { headers }));
}

/** The library-index cache entries minted for this database. */
const libraryKeys = (db: string) => __cache.keys().filter((k) => k.includes(`u,library-index,${A},`) && k.includes(`"${db}"`));

const stores: Record<string, UserStore> = {};

beforeAll(async () => {
  useUserFiles();
  for (const db of [PLAY_DB, BUMP_DB]) {
    stores[db] = forUserAt(A, db);
    await seedUser(stores[db], "A");
    await pinLibrarySeq(db);
  }
  // Two databases seeded, as cached-reads.test.ts's beforeAll (23-31 s for two under load, 70489).
}, 120_000);

describe("70490-3: the library version and ETag follow meta.library_seq", () => {
  it("a play of a library track moves neither the version, the ETag nor the cache key", async () => {
    const s = stores[PLAY_DB];
    expect(await s.getLibraryIndexVersion()).toBe("20");
    const first = await route(PLAY_DB);
    expect(first.status).toBe(200);
    const tag20 = first.headers.get("etag")!;
    expect(tag20).toBe(await expectedTag(s, "20"));
    expect(((await first.json()) as { v: string }).v).toBe("20");
    expect(libraryKeys(PLAY_DB)).toHaveLength(1);

    // t1 is in pl-1, so this play adds nothing to the library.
    expect(await s.recordPlays([{ ...playOf("A", 1, 5), playedAt: new Date(Date.now() - 60_000).toISOString() }])).toBe(1);

    expect(await s.getLibraryIndexVersion()).toBe("20");
    const after = await route(PLAY_DB);
    expect(after.headers.get("etag")).toBe(await expectedTag(s, "20"));
    expect((await route(PLAY_DB, tag20)).status).toBe(304);
    expect(libraryKeys(PLAY_DB)).toHaveLength(1);
  });

  it("a structural storePlaylists moves the version to 21, the ETag and the cache key with it", async () => {
    const s = stores[BUMP_DB];
    expect(await s.getLibraryIndexVersion()).toBe("20");
    const first = await route(BUMP_DB);
    expect(first.status).toBe(200);
    const tag20 = first.headers.get("etag")!;
    expect(tag20).toBe(await expectedTag(s, "20"));
    const body20 = (await first.json()) as { v: string; playlists: string[] };
    expect(body20.v).toBe("20");
    expect(body20.playlists).not.toContain(NEW_PLAYLIST);
    expect(libraryKeys(BUMP_DB)).toHaveLength(1);

    // A playlist added: the id set changes, so this takes the rewrite tier, which bumps library_seq.
    await s.storePlaylists([playlistOf("A"), { ...playlistOf("A", "pl-added"), name: NEW_PLAYLIST }], "A-only-me");

    expect(await s.getLibraryIndexVersion()).toBe("21");
    // The browser's old tag no longer matches: a 200 with the new version and the new playlist.
    const after = await route(BUMP_DB, tag20);
    expect(after.status).toBe(200);
    expect(after.headers.get("etag")).toBe(await expectedTag(s, "21"));
    expect(after.headers.get("etag")).not.toBe(tag20);
    const body21 = (await after.json()) as { v: string; playlists: string[] };
    expect(body21.v).toBe("21");
    expect(body21.playlists).toContain(NEW_PLAYLIST);
    expect(libraryKeys(BUMP_DB)).toHaveLength(2);
  });
});
