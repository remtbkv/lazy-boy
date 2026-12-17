// Lane 71024, finding 71024-1 (shrunk from property P8, seed 0x71024a): a playlist stored with an
// empty name puts -1 into a library track's `playlists` list. db.ts:2081-2082 "`playlists` holds
// indexes into LibraryIndex.playlists (empty for a track that is only in Liked Songs)"; -1 is the
// "none" value of the interned tables (db.ts:2064 "-1 means "none" (no art, no album, no
// source)"), which readLibraryIndex's `named.set(String(r.id), playlists.put(r.name))` stores for
// a "" name and then pushes as a membership (db.ts:2281, 2305). Real store on a throwaway SQLite
// file, the real gate over a stubbed auth(), forUser mapped to that file.
import { describe, expect, it, vi } from "vitest";
import type { Uid } from "@/lib/identity";

const who = vi.hoisted(() => ({ session: null as unknown }));
vi.mock("@/lib/auth", () => ({ auth: async () => who.session }));
vi.mock("@/lib/db", async (orig) => {
  const real = await orig<typeof import("@/lib/db")>();
  return { ...real, forUser: (uid: Uid) => real.forUserAt(uid, "s-71024-1") };
});

const { forUserAt } = await import("@/lib/db");
const { useUserFiles } = await import("./isolation/user-dbs");
const { GET } = await import("@/app/api/search/library/route");

const UID = "aaaaaaaaaaaa";
const song = { id: "t0", title: "Song", artist: "Artist", uri: "spotify:track:t0", album: null, albumImage: null, durationMs: 200_000, addedAt: "2026-01-01T00:00:00.000Z" };

describe("71024-1: a playlist with an empty name", () => {
  it("every library track's playlists entries index LibraryIndex.playlists", async () => {
    useUserFiles();
    const store = forUserAt(UID as Uid, "s-71024-1");
    await store.storePlaylists([{ id: "pl0", name: "", ownerId: "me", image: null, trackCount: 1 }], "me");
    await store.storePlaylistTracks("pl0", [song], "snap-pl0");
    who.session = { uid: UID, admin: false, expires: "2099-01-01T00:00:00.000Z" };
    const res = await GET(new Request("http://127.0.0.1:3000/api/search/library"));
    expect(res.status).toBe(200);
    const body = (await res.json()) as { playlists: string[]; tracks: [string, string, number, number, number[]][] };
    expect(body.tracks.map((t) => t[0])).toEqual(["Song"]);
    for (const t of body.tracks) for (const p of t[4]) expect(p >= 0 && p < body.playlists.length, `playlists index ${p} of ${JSON.stringify(body.playlists)}`).toBe(true);
  });
});
