// Lane 71769, 71740 For Rem 6 (pending Rem): Merge and Clean say how many local files and podcast
// episodes their copy left out ("N local files or episodes left out"), which normTrack drops from
// every copy. Merge counts them on its read; Clean counts them on a fresh read, or from a stored
// copy of the same snapshot as every entry Spotify lists that the copy lacks, and says nothing when
// the stored copy is of another snapshot. Merge runs the real Spotify client against a scripted
// fetch; Clean runs on the owner's store with a fake Spotify.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { leftOutNote } from "@/lib/toast-notes";
import { cleanPhase1 } from "@/lib/clean/run";
import type { Track } from "@/lib/spotify/types";
import { ownerStore, ownerUid } from "./owner-store";
import { resetStore } from "./adversarial/helpers";

const rawTrack = (id: string) => ({ id, name: `song ${id}`, uri: `spotify:track:${id}`, type: "track", artists: [{ name: "a" }], album: { name: "al", images: [] }, duration_ms: 200_000 });
const rawLocal = (n: string) => ({ id: null, name: `local ${n}`, uri: `spotify:local:x:y:${n}:100`, is_local: true, type: "track", artists: [{ name: "me" }], duration_ms: 100_000 });
const rawEpisode = (id: string) => ({ id, name: `episode ${id}`, uri: `spotify:episode:${id}`, type: "episode", artists: [], duration_ms: 1_000_000 });

const track = (id: string): Track => ({ id, title: `song ${id}`, artist: "a", uri: `spotify:track:${id}`, album: undefined, albumImage: null, durationMs: 200_000 });

describe("the toast's tail (lib/toast-notes.ts leftOutNote)", () => {
  it("is empty for none, singular for one, plural past one", () => {
    expect(leftOutNote(undefined)).toBe("");
    expect(leftOutNote(0)).toBe("");
    expect(leftOutNote(1)).toBe(", 1 local file or episode left out");
    expect(leftOutNote(3)).toBe(", 3 local files or episodes left out");
  });
});

describe("Merge counts what its copy left out", () => {
  const added: string[] = [];
  beforeEach(() => {
    added.length = 0;
    const items: Record<string, unknown[]> = {
      p1: [rawTrack("a"), rawLocal("1"), rawEpisode("e1"), null],
      p2: [rawTrack("b"), rawLocal("2")],
    };
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
      const m = url.pathname.match(/^\/v1\/playlists\/([^/]+)(\/items)?$/);
      if ((init?.method ?? "GET") === "POST") {
        if (url.pathname === "/v1/me/playlists") return Response.json({ id: "new" });
        if (url.pathname === "/v1/playlists/new/items") {
          added.push(...(JSON.parse(String(init!.body)) as { uris: string[] }).uris);
          return Response.json({ snapshot_id: "s" });
        }
      }
      if (m && !m[2]) {
        return Response.json({ id: m[1], name: `list ${m[1]}`, owner: { id: "rem-spotify" }, items: { total: items[m[1]].length }, images: [], public: false, collaborative: false, snapshot_id: `snap-${m[1]}` });
      }
      if (m && m[2]) {
        const list = items[m[1]].map((x) => ({ added_at: "2026-10-01T12:00:00Z", item: x }));
        return Response.json({ items: list, next: null, total: list.length });
      }
      throw new Error(`unexpected ${init?.method ?? "GET"} ${url.pathname}`);
    });
  });
  afterEach(() => vi.unstubAllGlobals());

  it("two local files and one episode across the sources: leftOut 3, the copy holds the two songs", async () => {
    const { spotifyClient } = await import("@/lib/spotify");
    const sp = spotifyClient(ownerUid(), { uid: ownerUid(), accessToken: "tok" }, true, "test");
    const r = await sp.mergePlaylists(["p1", "p2"]);
    expect(r).toMatchObject({ id: "new", count: 2, leftOut: 3 });
    expect(added).toEqual(["spotify:track:a", "spotify:track:b"]);
  });
});

describe("Clean counts what its copy left out", () => {
  const SNAP = "snap-t";
  function fakeSpotify(o: { snapshot: string; trackCount: number; fresh?: { tracks: Track[]; leftOut: number } }) {
    return {
      playlist: async () => ({ id: "tgt", name: "Target", ownerId: "rem-spotify", ownerName: "Rem", description: "", trackCount: o.trackCount, image: null, public: false, collaborative: false, snapshot: o.snapshot }),
      createPlaylist: async () => "cleaned",
      addItems: async () => {},
      playlistTracksCounted: async () => o.fresh ?? { tracks: [], leftOut: 0 },
    } as unknown as Parameters<typeof cleanPhase1>[0];
  }
  async function seed(stored: Track[] | null) {
    const s = ownerStore();
    await s.storePlaylists([{ id: "tgt", name: "Target", ownerId: "rem-spotify", image: null, trackCount: 5 }], "rem-spotify");
    if (stored) await s.storePlaylistTracks("tgt", stored, SNAP);
    await s.storeSavedTracks([{ ...track("b"), addedAt: "2026-10-02T12:00:00Z" }]); // b is saved elsewhere: removed
    await s.setLibrarySyncedAt();
  }
  beforeEach(resetStore);

  it("from a stored copy of the same snapshot: the entries Spotify lists that the copy lacks", async () => {
    await seed([track("a"), track("b"), track("c")]);
    const { result } = await cleanPhase1(fakeSpotify({ snapshot: SNAP, trackCount: 5 }), ownerStore(), "tgt", false);
    expect(result).toMatchObject({ kept: 2, removed: 1, leftOut: 2 });
  });

  it("from a stored copy of another snapshot: nothing said", async () => {
    await seed([track("a"), track("b"), track("c")]);
    const { result } = await cleanPhase1(fakeSpotify({ snapshot: "snap-newer", trackCount: 5 }), ownerStore(), "tgt", false);
    expect(result.removed).toBe(1);
    expect(result.leftOut).toBeUndefined();
  });

  it("from a fresh read: the read's own count", async () => {
    await seed(null);
    const fresh = { tracks: [track("a"), track("b")], leftOut: 1 };
    const { result } = await cleanPhase1(fakeSpotify({ snapshot: SNAP, trackCount: 3, fresh }), ownerStore(), "tgt", false);
    expect(result).toMatchObject({ kept: 1, removed: 1, leftOut: 1 });
  });
});
