// Lane 71790, finding 71785-9 (first item): Clean's Phase 2 re-reads the target and mirrors
// "Cleaned: X" and the backup to it. A target read that comes back empty (the target emptied on
// Spotify in the seconds the reconcile runs) took every kept song out of "Cleaned: X" and replaced
// the backup with nothing. Known answers (Resources stubbed, the library scan mocked out, the
// throwaway store):
// - Phase 1 kept [A, C] and backed up [B]; the fresh target read is empty: no write to either
//   playlist, the answer says nothing changed;
// - the fresh target read is [A, B, C] as before: still no write (control).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Service } from "@/lib/spotify/service";
import type { Track } from "@/lib/spotify/types";
import { ownerStore } from "./owner-store";

vi.mock("@/lib/sync/library", () => ({ syncLibrary: async () => {} }));

const track = (id: string): Track => ({
  id,
  uri: `spotify:track:${id}`,
  title: id,
  artist: "Artist",
  album: "Album",
  albumImage: null,
  durationMs: 1000,
});
const A = track("l71790ea");
const B = track("l71790eb");
const C = track("l71790ec");

function scripted(fresh: Track[]) {
  const writes: string[] = [];
  const svc = new Service(async () => "t");
  Object.assign(svc.resources, {
    playlist: async (id: string) => ({ id, name: "Mix", snapshot: "s1", trackCount: fresh.length }),
    playlistTracks: async () => fresh,
    removeItems: async (id: string) => {
      writes.push(`remove ${id}`);
    },
    addItemsAt: async (id: string) => {
      writes.push(`addAt ${id}`);
    },
    replaceItems: async (id: string, uris: string[]) => {
      writes.push(`replace ${id} ${uris.length}`);
    },
    createPlaylist: async () => {
      writes.push("create");
      return "l71790enew";
    },
    addItems: async (id: string) => {
      writes.push(`add ${id}`);
    },
  });
  return { svc, writes };
}

describe("71785-9: Phase 2 does not mirror an emptied target", () => {
  const store = ownerStore();
  const ctx = {
    targetId: "l71790et",
    name: "Cleaned: Mix",
    cleanedId: "l71790ecleaned",
    backupId: "l71790ebackup",
    backup: true,
    backupName: "Dupes removed from: Mix",
    kept: [A, C],
    removed: [B],
  };

  beforeEach(async () => {
    vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
      throw new Error(`unscripted fetch ${String(input)}`);
    });
    await store.storeSavedTracks([B]);
  });
  afterEach(() => vi.unstubAllGlobals());

  it("an empty fresh read writes nothing", async () => {
    const { reconcileClean } = await import("@/lib/clean/run");
    const { svc, writes } = scripted([]);
    const r = await reconcileClean(svc, store, ctx);
    expect(writes).toEqual([]);
    expect(r).toEqual({ changed: false, name: "Cleaned: Mix", added: 0, removed: 0 });
  });

  it("an unchanged fresh read writes nothing (control)", async () => {
    const { reconcileClean } = await import("@/lib/clean/run");
    const { svc, writes } = scripted([A, B, C]);
    const r = await reconcileClean(svc, store, ctx);
    expect(writes).toEqual([]);
    expect(r.changed).toBe(false);
  });
});
