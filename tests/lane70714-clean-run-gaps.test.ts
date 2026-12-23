// Lane 70714 (hand mutants over src/lib/clean/run.ts after 8ab159ff). Cases for the run.ts lines
// tests/lane70214-clean-run.test.ts and tests/lane70214-clean-late-backup.test.ts leave open: Phase 2's
// exclusions on a re-clean and on a renamed backup, the late backup's fill being awaited, and the two
// store writes of the target's tracks.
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

const ME = "me";
const store = ownerStore();
const T = (id: string) => track(id);

type Pl = { id: string; name: string; ownerId: string; tracks: Track[] };

/** An in-memory Spotify account; every write waits one macrotask, as a network call would. */
function fakeSpotify(init: { playlists: Pl[]; liked?: Track[] }) {
  const byUri = new Map<string, Track>();
  const pls = new Map<string, Pl>();
  for (const p of init.playlists) {
    pls.set(p.id, { ...p, tracks: [...p.tracks] });
    for (const t of p.tracks) byUri.set(t.uri, t);
  }
  let liked = [...(init.liked ?? [])];
  for (const t of liked) byUri.set(t.uri, t);
  let n = 0;
  const reads = new Map<string, number>();
  // Called on each playlistTracks read with the read's 1-based count for that playlist.
  let onRead: (id: string, count: number) => void = () => {};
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
    playlistTracks: async (id: string) => {
      const c = (reads.get(id) ?? 0) + 1;
      reads.set(id, c);
      onRead(id, c);
      return [...get(id).tracks];
    },
    // Clean reads an uncached target through it since 71769 (71740 For Rem 6); counted as a read.
    playlistTracksCounted: async (id: string) => {
      const c = (reads.get(id) ?? 0) + 1;
      reads.set(id, c);
      onRead(id, c);
      return { tracks: [...get(id).tracks], leftOut: 0 };
    },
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
      return id;
    },
    addItems: async (id: string, uris: string[]) => {
      await tick();
      get(id).tracks.push(...uris.map((u) => byUri.get(u)!));
    },
    addItemsAt: async (id: string, uris: string[], position: number) => {
      await tick();
      get(id).tracks.splice(position, 0, ...uris.map((u) => byUri.get(u)!));
    },
    removeItems: async (id: string, uris: string[]) => {
      await tick();
      const p = get(id);
      p.tracks = p.tracks.filter((t) => !uris.includes(t.uri));
    },
    replaceItems: async (id: string, uris: string[]) => {
      await tick();
      get(id).tracks = uris.map((u) => byUri.get(u)!);
    },
  };
  return {
    sp: sp as never,
    raw: sp,
    ids: (id: string) => get(id).tracks.map((t) => t.id),
    named: (name: string) => [...pls.values()].filter((p) => p.name === name),
    like: (t: Track) => {
      byUri.set(t.uri, t);
      liked = [t, ...liked];
    },
    unlike: (id: string) => {
      liked = liked.filter((t) => t.id !== id);
    },
    rename: (pl: string, name: string) => {
      get(pl).name = name;
    },
    append: (pl: string, t: Track) => {
      byUri.set(t.uri, t);
      get(pl).tracks.push(t);
    },
    setOnRead: (f: (id: string, count: number) => void) => {
      onRead = f;
    },
  };
}

const storedIds = async (id: string) => (await store.getPlaylistTracks(id)).map((t) => t.id);

// The file's first store open can pass the 10 s hook default under load (70475-19).
beforeEach(resetStore, 60_000);

describe("reconcileClean: what Phase 2 excludes from the library", () => {
  it("re-cleaning a playlist whose earlier Cleaned: output still exists leaves the new one whole", async () => {
    const f = fakeSpotify({
      playlists: [
        { id: "tgt", name: "Road", ownerId: ME, tracks: ["A", "B", "C"].map(T) },
        { id: "old", name: "Cleaned: Road", ownerId: ME, tracks: ["A", "B"].map(T) },
      ],
      liked: [T("C")],
    });
    await syncLibrary(f.sp, store);
    const { ctx } = await cleanPhase1(f.sp, store, "tgt", true);
    expect(f.ids(ctx!.cleanedId)).toEqual(["A", "B"]);
    const r = await reconcileClean(f.sp, store, ctx!);
    expect(r).toEqual({ changed: false, name: "Cleaned: Road", added: 0, removed: 0 });
    expect(f.ids(ctx!.cleanedId)).toEqual(["A", "B"]);
  });

  it("a backup renamed between the phases is still not library: a song unliked since goes back", async () => {
    const f = fakeSpotify({
      playlists: [{ id: "tgt", name: "Road", ownerId: ME, tracks: ["A", "B", "C"].map(T) }],
      liked: [T("B")],
    });
    await syncLibrary(f.sp, store);
    const { ctx } = await cleanPhase1(f.sp, store, "tgt", true);
    expect(f.ids(ctx!.backupId!)).toEqual(["B"]);
    f.rename(ctx!.backupId!, "Bin");
    f.unlike("B");
    const r = await reconcileClean(f.sp, store, ctx!);
    expect(r).toEqual({ changed: true, name: "Cleaned: Road", added: 1, removed: 0 });
    expect(f.ids(ctx!.cleanedId)).toEqual(["A", "B", "C"]);
    expect(f.ids(ctx!.backupId!)).toEqual([]);
  });
});

describe("reconcileClean: a failed take-out", () => {
  it("fails the reconcile instead of reporting the song taken out", async () => {
    const f = fakeSpotify({
      playlists: [{ id: "tgt", name: "Road", ownerId: ME, tracks: ["A", "B", "C", "A"].map(T) }],
      liked: [T("Z")],
    });
    await syncLibrary(f.sp, store);
    const { ctx } = await cleanPhase1(f.sp, store, "tgt", false); // only an in-playlist copy
    expect(f.ids(ctx!.cleanedId)).toEqual(["A", "B", "C"]);
    f.like(T("B"));
    f.raw.removeItems = async () => {
      await new Promise((r) => setTimeout(r, 0));
      throw new Error("Spotify 502 on remove");
    };
    await expect(reconcileClean(f.sp, store, ctx!)).rejects.toThrow("Spotify 502 on remove");
  });
});

describe("reconcileClean: the late backup", () => {
  it("control: it holds the song the refresh found when the reconcile reports done", async () => {
    const f = fakeSpotify({
      playlists: [{ id: "tgt", name: "Road", ownerId: ME, tracks: ["A", "A", "B"].map(T) }],
    });
    await syncLibrary(f.sp, store);
    const { ctx } = await cleanPhase1(f.sp, store, "tgt", true);
    expect(ctx!.backupId).toBeNull();
    f.like(T("B"));
    const ok = await reconcileClean(f.sp, store, ctx!);
    expect(ok).toEqual({ changed: true, name: "Cleaned: Road", added: 0, removed: 1 });
    expect(f.named("Dupes removed from: Road").map((p) => p.tracks.map((t) => t.id))).toEqual([["B"]]);
  });

  it("a failed fill of the late backup fails the reconcile instead of reporting it tidied", async () => {
    const f = fakeSpotify({
      playlists: [{ id: "tgt", name: "Road", ownerId: ME, tracks: ["A", "A", "B"].map(T) }],
    });
    await syncLibrary(f.sp, store);
    const { ctx } = await cleanPhase1(f.sp, store, "tgt", true);
    f.like(T("B"));
    f.raw.addItems = async () => {
      await new Promise((r) => setTimeout(r, 0));
      throw new Error("Spotify 502 on add");
    };
    await expect(reconcileClean(f.sp, store, ctx!)).rejects.toThrow("Spotify 502 on add");
  });
});

describe("the store's copy of the target's tracks", () => {
  it("Phase 1 stores the target it had to read from Spotify", async () => {
    const f = fakeSpotify({
      playlists: [{ id: "tgt", name: "Road", ownerId: ME, tracks: ["A", "B"].map(T) }],
      liked: [T("B")],
    });
    await syncLibrary(f.sp, store);
    await store.storePlaylistTracks("tgt", []);
    expect(await storedIds("tgt")).toEqual([]);
    await cleanPhase1(f.sp, store, "tgt", false);
    expect(await storedIds("tgt")).toEqual(["A", "B"]);
  });

  it("Phase 2 stores the target as its own read found it, not as the scan before it did", async () => {
    const f = fakeSpotify({
      playlists: [{ id: "tgt", name: "Road", ownerId: ME, tracks: ["A", "B", "C"].map(T) }],
      liked: [T("C")],
    });
    await syncLibrary(f.sp, store); // read 1 of tgt
    const { ctx } = await cleanPhase1(f.sp, store, "tgt", false); // cached: no read
    // Read 2 is the reconcile's scan; a song lands on the target right after it, before read 3.
    f.setOnRead((id, c) => {
      if (id === "tgt" && c === 2) queueMicrotask(() => f.append("tgt", T("D")));
    });
    await reconcileClean(f.sp, store, ctx!);
    expect(await storedIds("tgt")).toEqual(["A", "B", "C", "D"]);
    expect(f.ids(ctx!.cleanedId)).toEqual(["A", "B", "D"]);
  });
});
