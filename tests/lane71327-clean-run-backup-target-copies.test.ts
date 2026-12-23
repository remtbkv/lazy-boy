// Lane 71383, finding 71327-1 (lane 71327's seeded random mutant M13). Pins src/lib/clean/run.ts:130
// `const removedFresh = intersect(targetFresh, libraryFresh);`: intersect keeps its first argument's copies
// (src/lib/spotify/domain.ts:44-46), so Phase 2's backup mirror (run.ts:156 replaceItems, :160 addItems)
// holds the target's own copies, as Phase 1's backup does (run.ts:68). With the arguments swapped the backup
// held the library's release of each duplicate, and every clean test passed, because each one makes a
// duplicate with one id and URI on both sides. Here the song liked between the phases is another release
// (id B2) of the target's B.
//
// Harness copied from tests/lane70214-clean-run.test.ts. Real: cleanPhase1, reconcileClean, syncLibrary,
// db.ts against the throwaway SQLite file from tests/setup.ts. Stubbed: Spotify, as an in-memory account.
import { beforeEach, describe, expect, it } from "vitest";
import type { Track } from "@/lib/spotify/types";
import { cleanPhase1, reconcileClean } from "@/lib/clean/run";
import { syncLibrary } from "@/lib/sync/library";
import { ownerStore } from "./owner-store";
import { resetStore, track } from "./adversarial/helpers";

const ME = "me";
const store = ownerStore();
const T = (id: string) => track(id);

type Pl = { id: string; name: string; ownerId: string; tracks: Track[] };

/** An in-memory Spotify account: playlists, Liked Songs, and a log of every write in order. */
function fakeSpotify(init: { playlists: Pl[]; liked?: Track[] }) {
  const byUri = new Map<string, Track>();
  const pls = new Map<string, Pl>();
  for (const p of init.playlists) {
    pls.set(p.id, { ...p, tracks: [...p.tracks] });
    for (const t of p.tracks) byUri.set(t.uri, t);
  }
  let liked = [...(init.liked ?? [])];
  for (const t of liked) byUri.set(t.uri, t);
  const log: string[] = [];
  let n = 0;
  const get = (id: string) => {
    const p = pls.get(id);
    if (!p) throw new Error(`no playlist ${id}`);
    return p;
  };
  const tick = () => new Promise((r) => setTimeout(r, 0));
  const sp = {
    me: async () => ({ id: ME, displayName: ME, image: null }),
    myPlaylistsAll: async () =>
      [...pls.values()].map((p) => ({ id: p.id, name: p.name, ownerId: p.ownerId, image: null, trackCount: p.tracks.length, description: "" })),
    playlist: async (id: string) => {
      const p = get(id);
      return { id: p.id, name: p.name, ownerId: p.ownerId, image: null, trackCount: p.tracks.length, description: "" };
    },
    playlistTracks: async (id: string) => [...get(id).tracks],
    savedTracksHead: async () => ({ total: liked.length, topAddedAt: null }),
    savedTracks: async () => [...liked],
    savedTracksPage: async () => {
      const tracks = [...liked];
      return { tracks, total: tracks.length, topAddedAt: null, next: null };
    },
    createPlaylist: async (name: string) => {
      await tick();
      const id = `new${++n}`;
      pls.set(id, { id, name: name.slice(0, 100), ownerId: ME, tracks: [] });
      log.push(`create ${id} ${name}`);
      return id;
    },
    addItems: async (id: string, uris: string[]) => {
      await tick();
      get(id).tracks.push(...uris.map((u) => byUri.get(u)!));
      log.push(`add ${id} ${uris.length}`);
    },
    addItemsAt: async (id: string, uris: string[], position: number) => {
      await tick();
      get(id).tracks.splice(position, 0, ...uris.map((u) => byUri.get(u)!));
      log.push(`addAt ${id} ${position}`);
    },
    removeItems: async (id: string, uris: string[]) => {
      await tick();
      const p = get(id);
      p.tracks = p.tracks.filter((t) => !uris.includes(t.uri));
      log.push(`remove ${id} ${uris.length}`);
    },
    replaceItems: async (id: string, uris: string[]) => {
      await tick();
      get(id).tracks = uris.map((u) => byUri.get(u)!);
      log.push(`replace ${id} ${uris.length}`);
    },
  };
  return {
    sp: sp as never,
    log,
    ids: (id: string) => get(id).tracks.map((t) => t.id),
    like: (t: Track) => {
      byUri.set(t.uri, t);
      liked = [t, ...liked];
    },
  };
}

/** Seed the store the way a finished library scan leaves it, from what the account held then. */
async function scanned(f: ReturnType<typeof fakeSpotify>) {
  await syncLibrary(f.sp, store);
}

// Same allowance as lane70214-clean-run.test.ts (70475-19): the first store open can pass the 10 s hook default in full runs.
beforeEach(resetStore, 60_000);

describe("reconcileClean: the backup mirror holds the target's own copies (71327-1)", () => {
  it("another release of a target song liked between the phases: the backup gets the target's B, not the liked B2", async () => {
    const f = fakeSpotify({
      playlists: [{ id: "tgt", name: "Road", ownerId: ME, tracks: ["A", "B", "C"].map(T) }],
      liked: [T("C")],
    });
    await scanned(f);
    const { ctx } = await cleanPhase1(f.sp, store, "tgt", true);
    expect(f.ids(ctx!.cleanedId)).toEqual(["A", "B"]);
    expect(f.ids(ctx!.backupId!)).toEqual(["C"]);
    f.like(track("B2", { artist: "Artist B", title: "Song B" }));
    const r = await reconcileClean(f.sp, store, ctx!);
    expect(r).toEqual({ changed: true, name: "Cleaned: Road", added: 0, removed: 1 });
    expect(f.ids(ctx!.cleanedId)).toEqual(["A"]);
    expect(f.ids(ctx!.backupId!)).toEqual(["B", "C"]);
  });
});
