// Lane 71790, finding 71785-4: Merge, Save diff and Clean create a playlist, then fill it; when an
// add failed (a 502 on the second batch of 100), the half-filled playlist stayed on Spotify with no
// row in the store. Merging again made a second one, and the next scan listed the stray one as an
// owned playlist that Clean then counted as library. Known answers (Resources stubbed, the
// throwaway store):
// - Merge of 120 + 30 songs, the second add answers 502: the new playlist is unfollowed, the
//   action's error stands;
// - Save diff, the add answers 502: unfollowed;
// - Clean, the "Cleaned: X" fill answers 502: unfollowed, no backup made;
// - Clean, the backup's fill answers 502: the backup and "Cleaned: X" are both unfollowed;
// - an unfollow that fails too leaves the fill's error as the answer;
// - a fill that succeeds unfollows nothing.
// Global fetch throws, so a call this file did not script never reaches Spotify.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Service } from "@/lib/spotify/service";
import { SpotifyError } from "@/lib/spotify/client";
import type { Track } from "@/lib/spotify/types";
import { ownerStore } from "./owner-store";

const track = (id: string): Track => ({
  id,
  uri: `spotify:track:${id}`,
  title: id,
  artist: "Artist",
  album: "Album",
  albumImage: null,
  durationMs: 1000,
});

type Script = { failAddOn?: string; failUnfollow?: boolean; lists?: Record<string, Track[]> };

function scripted(script: Script) {
  const s = {
    made: [] as { id: string; name: string; uris: string[] }[],
    unfollowed: [] as string[],
  };
  const svc = new Service(async () => "t");
  Object.assign(svc.resources, {
    playlist: async (id: string) => ({ id, name: `name-${id}`, snapshot: "s0", trackCount: script.lists?.[id]?.length ?? 0 }),
    playlistTracks: async (id: string) => script.lists?.[id] ?? [],
    // Land 71758: converge reads a playlist with what was left out (lane 71769 FR6) and its create answers
    // the name it sent.
    playlistTracksCounted: async (id: string) => ({ tracks: script.lists?.[id] ?? [], leftOut: 0 }),
    createPlaylist: async (name: string) => {
      const id = `l71790new${s.made.length + 1}`;
      s.made.push({ id, name, uris: [] });
      return { id, name };
    },
    // Resources.addItems sends batches of 100; the scripted one fails on its second batch.
    addItems: async (id: string, uris: string[]) => {
      const made = s.made.find((m) => m.id === id)!;
      for (let i = 0; i < uris.length; i += 100) {
        if (script.failAddOn === made.name && i > 0) throw new SpotifyError(502, '{"error":{"status":502,"message":"Bad gateway."}}');
        if (script.failAddOn === made.name && uris.length <= 100) throw new SpotifyError(502, '{"error":{"status":502,"message":"Bad gateway."}}');
        made.uris.push(...uris.slice(i, i + 100));
      }
    },
  });
  // Lane 72755: the unfollow runs on the patient client, which waits out the fill's rate limit.
  Object.assign(svc.patientResources, {
    unfollowPlaylist: async (id: string) => {
      if (script.failUnfollow) throw new SpotifyError(500, "unfollow failed");
      s.unfollowed.push(id);
    },
  });
  return { svc, s };
}

const left = (s: { made: { id: string }[]; unfollowed: string[] }) =>
  s.made.map((m) => m.id).filter((id) => !s.unfollowed.includes(id));

beforeEach(() => {
  vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
    throw new Error(`unscripted fetch ${String(input)}`);
  });
});
afterEach(() => vi.unstubAllGlobals());

describe("71785-4: a create whose fill fails leaves no playlist behind", () => {
  const lists = {
    l71790m1: Array.from({ length: 120 }, (_, i) => track(`l71790a${i}`)),
    l71790m2: Array.from({ length: 30 }, (_, i) => track(`l71790b${i}`)),
  };

  it("Merge: the second add's 502 unfollows the new playlist and the error stands", async () => {
    const { svc, s } = scripted({ lists, failAddOn: "name-l71790m1 + name-l71790m2" });
    await expect(svc.mergePlaylists(["l71790m1", "l71790m2"])).rejects.toMatchObject({ status: 502 });
    expect(s.made.length).toBe(1);
    expect(left(s)).toEqual([]);
  });

  it("Merge that fills: nothing unfollowed", async () => {
    const { svc, s } = scripted({ lists });
    const r = await svc.mergePlaylists(["l71790m1", "l71790m2"]);
    expect(r.count).toBe(150);
    expect(s.unfollowed).toEqual([]);
  });

  it("Save diff: the add's 502 unfollows the new playlist", async () => {
    const { svc, s } = scripted({ failAddOn: "Diff" });
    await expect(svc.createFromUris("Diff", ["spotify:track:x"])).rejects.toMatchObject({ status: 502 });
    expect(left(s)).toEqual([]);
  });

  it("an unfollow that fails too: the fill's error is the answer", async () => {
    const { svc } = scripted({ failAddOn: "Diff", failUnfollow: true });
    await expect(svc.createFromUris("Diff", ["spotify:track:x"])).rejects.toMatchObject({ status: 502 });
  });
});

describe("71785-4: Clean's Phase 1", () => {
  const A = track("l71790ca");
  const B = track("l71790cb");
  const C = track("l71790cc");
  const store = ownerStore();

  beforeEach(async () => {
    await store.setLibrarySyncedAt();
    await store.storeSavedTracks([B]); // B is saved elsewhere: Clean removes it from the target
    await store.storePlaylistTracks("l71790ct", [A, B, C], "s0");
  });

  it("the cleaned playlist's fill fails: it is unfollowed and no backup is made", async () => {
    const { cleanPhase1 } = await import("@/lib/clean/run");
    const { svc, s } = scripted({ failAddOn: "Cleaned: name-l71790ct" });
    await expect(cleanPhase1(svc, store, "l71790ct", true)).rejects.toMatchObject({ status: 502 });
    expect(s.made.map((m) => m.name)).toEqual(["Cleaned: name-l71790ct"]);
    expect(left(s)).toEqual([]);
  });

  it("the backup's fill fails: the backup and the cleaned playlist are both unfollowed", async () => {
    const { cleanPhase1 } = await import("@/lib/clean/run");
    const { backupName } = await import("@/lib/clean/names");
    const { svc, s } = scripted({ failAddOn: backupName("name-l71790ct") });
    await expect(cleanPhase1(svc, store, "l71790ct", true)).rejects.toMatchObject({ status: 502 });
    expect(s.made.length).toBe(2);
    expect(left(s)).toEqual([]);
  });

  it("a clean that fills both: nothing unfollowed", async () => {
    const { cleanPhase1 } = await import("@/lib/clean/run");
    const { svc, s } = scripted({});
    const { result } = await cleanPhase1(svc, store, "l71790ct", true);
    expect(result.kept).toBe(2);
    expect(result.removed).toBe(1);
    expect(s.unfollowed).toEqual([]);
  });
});
