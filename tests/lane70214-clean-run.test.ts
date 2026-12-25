// Lane 70214, findings 70170-2 and 70170-3 (audit lane 70170, hand mutants over Clean's two phases,
// src/lib/clean/run.ts and src/lib/clean/names.ts). Before this file only
// tests/lane8382-clean-lock-ttl.test.ts ran cleanPhase1, through startCleanAction, checking `kept` and how
// many playlists were made; no test ran reconcileClean at all, so 15 one-line run.ts mutants (R1-R3,
// R8-R10, R12-R18, R20) and the backup-name clamp and prefix mutants (N3, N5) passed the whole suite.
// Each case here pins one behavior a user sees: which copies count as duplicates, the unique answer, the
// order of create, add and backup, the names Clean gives, and what Phase 2 puts back, takes out and
// mirrors.
//
// Real: cleanPhase1, reconcileClean, syncLibrary, db.ts against the throwaway SQLite file from
// tests/setup.ts. Stubbed: Spotify, as an in-memory account behind the Service methods Clean and the
// library sync call (sp is a parameter of both phases, so no fetch is reached).
import { beforeEach, describe, expect, it } from "vitest";
import type { Track } from "@/lib/spotify/types";
import { cleanPhase1, reconcileClean } from "@/lib/clean/run";
import { syncLibrary } from "@/lib/sync/library";
import { ownerStore } from "./owner-store";
import { resetStore, track } from "./adversarial/helpers";
import { copy } from "./copy-text";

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
    // Clean reads an uncached target through it since 71769 (71740 For Rem 6).
    playlistTracksCounted: async (id: string) => ({ tracks: [...get(id).tracks], leftOut: 0 }),
    savedTracksHead: async () => ({ total: liked.length, topAddedAt: null }),
    savedTracks: async () => [...liked],
    savedTracksPage: async () => {
      const tracks = [...liked];
      return { tracks, total: tracks.length, topAddedAt: null, next: null };
    },
    createPlaylist: async (name: string) => {
      await tick();
      const id = `new${++n}`;
      // Spotify stores at most 100 characters (resources.createPlaylist clamps what it sends).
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
    named: (name: string) => [...pls.values()].filter((p) => p.name === name),
    all: () => [...pls.values()],
    like: (t: Track) => {
      byUri.set(t.uri, t);
      liked = [t, ...liked];
    },
    unlike: (id: string) => {
      liked = liked.filter((t) => t.id !== id);
    },
    removeFrom: (pl: string, id: string) => {
      const p = get(pl);
      p.tracks = p.tracks.filter((t) => t.id !== id);
    },
    rename: (pl: string, name: string) => {
      get(pl).name = name;
    },
    failAdds: () => {
      sp.addItems = async () => {
        await tick();
        throw new Error("Spotify 502 on add");
      };
    },
  };
}

/** Seed the store the way a finished library scan leaves it, from what the account held then. */
async function scanned(f: ReturnType<typeof fakeSpotify>) {
  await syncLibrary(f.sp, store);
}

// 70475-19: the file's first store open, 1.3-3.7 s alone at load 41-79 (lane 70571; census 8.2 s), past the 10 s hook default in full runs.
beforeEach(resetStore, 60_000);

describe("cleanPhase1: which copies count, the unique answer, the order and the names", () => {
  it("keeps the songs saved nowhere else, in target order, and backs up the rest", async () => {
    const f = fakeSpotify({
      playlists: [
        { id: "tgt", name: "Road", ownerId: ME, tracks: ["A", "B", "C", "D"].map(T) },
        { id: "mine", name: "Mine", ownerId: ME, tracks: [T("B")] },
      ],
      liked: [T("D")],
    });
    await scanned(f);
    const { result, ctx } = await cleanPhase1(f.sp, store, "tgt", true);
    expect(result).toMatchObject({ name: "Cleaned: Road", kept: 2, removed: 2 });
    expect(result.unique).toBeUndefined();
    expect(f.ids(result.id!)).toEqual(["A", "C"]);
    expect(f.ids(ctx!.backupId!)).toEqual(["B", "D"]);
    // Create the cleaned playlist, fill it, then the backup, in that order.
    expect(f.log).toEqual([
      `create new1 Cleaned: Road`,
      `add new1 2`,
      `create new2 Dupes removed from: Road`,
      `add new2 2`,
    ]);
  });

  it("a failed add fails the clean instead of reporting a cleaned playlist", async () => {
    const f = fakeSpotify({
      playlists: [{ id: "tgt", name: "Road", ownerId: ME, tracks: ["A", "A", "B"].map(T) }],
    });
    await scanned(f);
    f.failAdds();
    await expect(cleanPhase1(f.sp, store, "tgt", false)).rejects.toThrow("Spotify 502 on add");
  });

  // Lane 71758: it used to build the library first; since 71752 A7 (finding 71740 A7) a store whose
  // first scan has not finished refuses, and the paced first scan builds it.
  it("on a cold store (never scanned) it refuses until the first scan has finished (71740 A7)", async () => {
    const f = fakeSpotify({
      playlists: [{ id: "tgt", name: "Road", ownerId: ME, tracks: ["A", "B"].map(T) }],
      liked: [T("B")],
    });
    await expect(cleanPhase1(f.sp, store, "tgt", false)).rejects.toThrow(copy("ER34"));
  });

  it("a target whose tracks are not cached yet is read from Spotify, not cleaned as empty", async () => {
    const f = fakeSpotify({
      playlists: [{ id: "tgt", name: "Road", ownerId: ME, tracks: ["A", "B"].map(T) }],
      liked: [T("B")],
    });
    await scanned(f);
    // The scan cached the target; drop its rows so Phase 1 finds none.
    await store.storePlaylistTracks("tgt", []);
    const { result } = await cleanPhase1(f.sp, store, "tgt", false);
    expect(result).toMatchObject({ kept: 1, removed: 1 });
  });

  it("re-cleaning a playlist does not count its earlier Cleaned: output as saved elsewhere", async () => {
    const f = fakeSpotify({
      playlists: [
        { id: "tgt", name: "Road", ownerId: ME, tracks: ["A", "B", "C"].map(T) },
        { id: "old", name: "Cleaned: Road", ownerId: ME, tracks: ["A", "B"].map(T) },
      ],
      liked: [T("C")],
    });
    await scanned(f);
    const { result } = await cleanPhase1(f.sp, store, "tgt", false);
    expect(result).toMatchObject({ kept: 2, removed: 1 });
    expect(f.ids(result.id!)).toEqual(["A", "B"]);
  });

  it("only in-playlist copies: a clean runs, no backup is made, and the collapsed copies are counted", async () => {
    const f = fakeSpotify({
      playlists: [{ id: "tgt", name: "Road", ownerId: ME, tracks: ["A", "B", "A", "B", "C"].map(T) }],
    });
    await scanned(f);
    const { result, ctx } = await cleanPhase1(f.sp, store, "tgt", true);
    expect(result).toMatchObject({ kept: 3, removed: 0, deduped: 2 });
    expect(result.unique).toBeUndefined();
    expect(ctx!.backupId).toBeNull();
    expect(f.all().map((p) => p.name).sort()).toEqual(["Cleaned: Road", "Road"]);
  });

  it("deduped counts only the collapsed copies, not the songs removed to the backup", async () => {
    const f = fakeSpotify({
      playlists: [{ id: "tgt", name: "Road", ownerId: ME, tracks: ["A", "A", "B", "C"].map(T) }],
      liked: [T("C")],
    });
    await scanned(f);
    const { result } = await cleanPhase1(f.sp, store, "tgt", false);
    expect(result).toMatchObject({ kept: 2, removed: 1, deduped: 1 });
  });

  it("with backup off no Dupes playlist is made", async () => {
    const f = fakeSpotify({
      playlists: [{ id: "tgt", name: "Road", ownerId: ME, tracks: ["A", "B"].map(T) }],
      liked: [T("B")],
    });
    await scanned(f);
    const { ctx } = await cleanPhase1(f.sp, store, "tgt", false);
    expect(ctx!.backupId).toBeNull();
    expect(f.all().map((p) => p.name).sort()).toEqual(["Cleaned: Road", "Road"]);
  });

  it("the backup name Clean records is the name Spotify stores (a 95-character playlist name)", async () => {
    const LONG = "L".repeat(95);
    const f = fakeSpotify({
      playlists: [{ id: "tgt", name: LONG, ownerId: ME, tracks: ["A", "B"].map(T) }],
      liked: [T("B")],
    });
    await scanned(f);
    const { result, ctx } = await cleanPhase1(f.sp, store, "tgt", true);
    const onSpotify = f.all().find((p) => p.id === ctx!.backupId)!.name;
    expect(onSpotify).toBe(`Dupes removed from: ${LONG}`.slice(0, 100));
    expect(ctx!.backupName).toBe(onSpotify);
    expect(result.name).toBe(f.all().find((p) => p.id === result.id)!.name);
  });
});

describe("reconcileClean: Phase 2 against what changed since the index was built", () => {
  it("a song liked between the scan and the clean comes out of the cleaned playlist into the backup", async () => {
    const f = fakeSpotify({
      playlists: [{ id: "tgt", name: "Road", ownerId: ME, tracks: ["A", "B", "C", "A"].map(T) }],
      liked: [T("Z")],
    });
    await scanned(f);
    const { ctx } = await cleanPhase1(f.sp, store, "tgt", true);
    expect(f.ids(ctx!.cleanedId)).toEqual(["A", "B", "C"]);
    f.like(T("B"));
    const r = await reconcileClean(f.sp, store, ctx!);
    expect(r).toEqual({ changed: true, name: "Cleaned: Road", added: 0, removed: 1 });
    expect(f.ids(ctx!.cleanedId)).toEqual(["A", "C"]);
  });

  it("songs unliked since the scan go back at their places in target order, and the backup shrinks", async () => {
    const f = fakeSpotify({
      playlists: [{ id: "tgt", name: "Road", ownerId: ME, tracks: ["A", "B", "C", "D", "E"].map(T) }],
      liked: ["B", "D"].map(T),
    });
    await scanned(f);
    const { ctx } = await cleanPhase1(f.sp, store, "tgt", true);
    expect(f.ids(ctx!.cleanedId)).toEqual(["A", "C", "E"]);
    expect(f.ids(ctx!.backupId!)).toEqual(["B", "D"]);
    f.unlike("B");
    f.unlike("D");
    const r = await reconcileClean(f.sp, store, ctx!);
    expect(r).toEqual({ changed: true, name: "Cleaned: Road", added: 2, removed: 0 });
    expect(f.ids(ctx!.cleanedId)).toEqual(["A", "B", "C", "D", "E"]);
    expect(f.ids(ctx!.backupId!)).toEqual([]);
  });

  it("one song unliked: it goes back and the backup keeps only the song still saved elsewhere", async () => {
    const f = fakeSpotify({
      playlists: [{ id: "tgt", name: "Road", ownerId: ME, tracks: ["A", "B", "C", "D"].map(T) }],
      liked: ["B", "D"].map(T),
    });
    await scanned(f);
    const { ctx } = await cleanPhase1(f.sp, store, "tgt", true);
    f.unlike("D");
    await reconcileClean(f.sp, store, ctx!);
    expect(f.ids(ctx!.cleanedId)).toEqual(["A", "C", "D"]);
    expect(f.ids(ctx!.backupId!)).toEqual(["B"]);
  });

  it("a rename of the cleaned playlist between the phases does not empty it", async () => {
    const f = fakeSpotify({
      playlists: [{ id: "tgt", name: "Road", ownerId: ME, tracks: ["A", "B", "C"].map(T) }],
      liked: [T("C")],
    });
    await scanned(f);
    const { ctx } = await cleanPhase1(f.sp, store, "tgt", false);
    f.rename(ctx!.cleanedId, "Road, tidy");
    const r = await reconcileClean(f.sp, store, ctx!);
    expect(r.changed).toBe(false);
    expect(f.ids(ctx!.cleanedId)).toEqual(["A", "B"]);
  });

  it("with backup off, a duplicate found by the refresh makes no backup", async () => {
    const f = fakeSpotify({
      playlists: [{ id: "tgt", name: "Road", ownerId: ME, tracks: ["A", "A", "B"].map(T) }],
    });
    await scanned(f);
    const { ctx } = await cleanPhase1(f.sp, store, "tgt", false);
    f.like(T("B"));
    await reconcileClean(f.sp, store, ctx!);
    expect(f.all().map((p) => p.name).sort()).toEqual(["Cleaned: Road", "Road"]);
  });

  it("control: nothing changed since the scan, nothing written and changed=false", async () => {
    const f = fakeSpotify({
      playlists: [{ id: "tgt", name: "Road", ownerId: ME, tracks: ["A", "B", "C"].map(T) }],
      liked: [T("C")],
    });
    await scanned(f);
    const { ctx } = await cleanPhase1(f.sp, store, "tgt", true);
    const before = f.log.length;
    const r = await reconcileClean(f.sp, store, ctx!);
    expect(r).toEqual({ changed: false, name: "Cleaned: Road", added: 0, removed: 0 });
    expect(f.log.slice(before)).toEqual([]);
  });
});
