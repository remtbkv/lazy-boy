// Lane 70214, finding 70170-1 (audit lane 70170). reconcileClean creates the "Dupes removed from: X"
// backup itself when Phase 1 made none and the refresh finds a duplicate (src/lib/clean/run.ts, the
// `else if (removedFresh.length)` branch), and wrote no store row for it. GOTCHAS ("Creating a playlist
// must also write the store") and recordNewPlaylist in actions.ts say every create records its playlist,
// because the grid renders only from the store; startCleanAction records Phase 1's two. The library scan
// reconcileClean runs comes before this create, so the backup stayed off /playlists until the next scan:
// up to 30 min in normal mode, 120 in economy, never in freeze.
//
// Real: cleanPhase1, reconcileClean, syncLibrary, db.ts on the throwaway SQLite file. Stubbed: Spotify,
// as an in-memory account behind the Service methods Clean and the library sync call.
import { beforeEach, describe, expect, it } from "vitest";
import type { Track } from "@/lib/spotify/types";
import type { UserStore } from "@/lib/db";
import { cleanPhase1, reconcileClean } from "@/lib/clean/run";
import { syncLibrary } from "@/lib/sync/library";
import { ownerStore } from "./owner-store";
import { resetStore, track } from "./adversarial/helpers";

const ME = "me";
const store = ownerStore();

function account(target: Track[]) {
  const byUri = new Map(target.map((t) => [t.uri, t] as const));
  const pls = new Map([["tgt", { id: "tgt", name: "Road", tracks: [...target] }]]);
  let liked: Track[] = [];
  let n = 0;
  const sp = {
    me: async () => ({ id: ME, displayName: ME, image: null }),
    myPlaylistsAll: async () =>
      [...pls.values()].map((p) => ({ id: p.id, name: p.name, ownerId: ME, image: null, trackCount: p.tracks.length, description: "" })),
    playlist: async (id: string) => {
      const p = pls.get(id)!;
      return { id, name: p.name, ownerId: ME, image: null, trackCount: p.tracks.length, description: "" };
    },
    playlistTracks: async (id: string) => [...pls.get(id)!.tracks],
    savedTracksHead: async () => ({ total: liked.length, topAddedAt: null }),
    savedTracks: async () => [...liked],
    savedTracksPage: async () => {
      const tracks = [...liked];
      return { tracks, total: tracks.length, topAddedAt: null, next: null };
    },
    createPlaylist: async (name: string) => {
      const id = `new${++n}`;
      pls.set(id, { id, name, tracks: [] });
      return id;
    },
    addItems: async (id: string, uris: string[]) => void pls.get(id)!.tracks.push(...uris.map((u) => byUri.get(u)!)),
    addItemsAt: async (id: string, uris: string[], at: number) => void pls.get(id)!.tracks.splice(at, 0, ...uris.map((u) => byUri.get(u)!)),
    removeItems: async (id: string, uris: string[]) => {
      const p = pls.get(id)!;
      p.tracks = p.tracks.filter((t) => !uris.includes(t.uri));
    },
    replaceItems: async (id: string, uris: string[]) => void (pls.get(id)!.tracks = uris.map((u) => byUri.get(u)!)),
  };
  return { sp: sp as never, pls, like: (t: Track) => void (liked = [t, ...liked]) };
}

beforeEach(resetStore);

describe("70170-1: the backup Phase 2 creates is recorded in the store", () => {
  it("a duplicate found by the refresh makes a backup, and /playlists' store lists it", async () => {
    const a = account(["A", "A", "B"].map((id) => track(id)));
    await syncLibrary(a.sp, store);
    const { ctx } = await cleanPhase1(a.sp, store, "tgt", true); // only an in-playlist copy: no backup yet
    expect(ctx!.backupId).toBeNull();
    a.like(track("B")); // liked between the scan and the clean
    await reconcileClean(a.sp, store, ctx!);

    const backup = [...a.pls.values()].find((p) => p.name === "Dupes removed from: Road");
    // The backup exists on Spotify and holds B.
    expect(backup?.tracks.map((t) => t.id)).toEqual(["B"]);
    const stored = await store.getStoredPlaylists();
    console.log(`[70170-1] on Spotify=${JSON.stringify([...a.pls.keys()])} stored=${JSON.stringify(stored.map((p) => p.id))}`);
    expect(stored.find((p) => p.id === backup!.id)).toMatchObject({
      name: "Dupes removed from: Road",
      ownerId: ME,
      trackCount: 1,
    });
  });

  it("a failed store write leaves the reconcile's result as it was (best-effort, as recordNewPlaylist)", async () => {
    const a = account(["A", "A", "B"].map((id) => track(id)));
    await syncLibrary(a.sp, store);
    const { ctx } = await cleanPhase1(a.sp, store, "tgt", true);
    a.like(track("B"));
    const failing = {
      ...store,
      upsertStoredPlaylist: async () => {
        throw new Error("store down");
      },
    } as UserStore;
    const r = await reconcileClean(a.sp, failing, ctx!);
    expect(r).toEqual({ changed: true, name: "Cleaned: Road", added: 0, removed: 1 });
    expect([...a.pls.values()].find((p) => p.name === "Dupes removed from: Road")?.tracks.map((t) => t.id)).toEqual(["B"]);
  });

  it("control: the cleaned playlist Phase 1 made is in the store once the reconcile's scan ran", async () => {
    const a = account(["A", "A", "B"].map((id) => track(id)));
    await syncLibrary(a.sp, store);
    const { ctx } = await cleanPhase1(a.sp, store, "tgt", true);
    a.like(track("B"));
    await reconcileClean(a.sp, store, ctx!);
    expect((await store.getStoredPlaylists()).map((p) => p.id)).toContain(ctx!.cleanedId);
  });
});
