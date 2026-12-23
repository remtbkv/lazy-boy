// docs/FRIENDS.md §3-4: the library scan stores Spotify's `public` flag (true, false, or unknown when
// Spotify sends none), and the store gives back exactly what the scan mapped. A friend sees only
// playlists stored as public, so a wrong mapping here shows or hides the wrong playlists.
import { beforeEach, describe, expect, it } from "vitest";
import { forUserAt } from "@/lib/db";
import type { Playlist } from "@/lib/spotify/types";
import { storedPlaylistOf } from "@/lib/sync/library";
import { A, nameDb, useUserFiles } from "./user-dbs";

const DB = `lb-u-${A}`;
const pl = (id: string, pub: boolean | null, collaborative = false): Playlist => ({
  id,
  name: `name ${id}`,
  description: "",
  ownerId: "me-a",
  ownerName: "me",
  trackCount: 1,
  image: null,
  public: pub as boolean,
  collaborative,
});

beforeEach(async () => {
  useUserFiles();
  await nameDb(A, DB);
});

describe("the scan's public flag", () => {
  it("maps Spotify's public true, false and null to public, not public and unknown", () => {
    expect(storedPlaylistOf(pl("t", true)).isPublic).toBe(true);
    expect(storedPlaylistOf(pl("f", false)).isPublic).toBe(false);
    expect(storedPlaylistOf(pl("n", null)).isPublic).toBeNull();
  });

  it("maps and stores Spotify's collaborative flag", async () => {
    expect(storedPlaylistOf(pl("c", true, true)).collaborative).toBe(true);
    expect(storedPlaylistOf(pl("o", true, false)).collaborative).toBe(false);
    const s = forUserAt(A, DB);
    await s.storePlaylists([pl("c", true, true), pl("o", true, false)].map(storedPlaylistOf), "me-a");
    expect(Object.fromEntries((await s.getStoredPlaylists()).map((p) => [p.id, p.collaborative]))).toEqual({ c: true, o: false });
  });

  it("the store keeps what the scan mapped, and a flip is stored on the next scan", async () => {
    const s = forUserAt(A, DB);
    await s.storePlaylists([pl("t", true), pl("f", false), pl("n", null)].map(storedPlaylistOf), "me-a");
    const flags = async () => Object.fromEntries((await s.getStoredPlaylists()).map((p) => [p.id, p.isPublic]));
    expect(await flags()).toEqual({ t: true, f: false, n: null });
    await s.storePlaylists([pl("t", false), pl("f", true), pl("n", null)].map(storedPlaylistOf), "me-a");
    expect(await flags()).toEqual({ t: false, f: true, n: null });
  });
});
