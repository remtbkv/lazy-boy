// Lane 71790, finding 71785-8: the dock's Clean picker lists followed playlists too, and the scan
// caches tracks for owned playlists only, so Clean reads a followed target live; in development mode
// Spotify refuses another account's playlist with a 403, and the toast was its raw body
// ({"error":{"status":403,"message":"Forbidden"}}). Clean now answers FORBIDDEN_PLAYLIST, the
// sentence the playlist page shows for the same refusal (and Merge on converge/final). Known answers:
// - the target's items read answers 403: Clean fails with FORBIDDEN_PLAYLIST, nothing created;
// - the target's header read answers 403: the same;
// - a 403 on the create (a write) is not relabeled: Spotify's body stands.
// Resources stubbed, the throwaway store; global fetch throws.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Service } from "@/lib/spotify/service";
import { SpotifyError } from "@/lib/spotify/client";
import { FORBIDDEN_PLAYLIST } from "@/lib/spotify/messages";
import type { Track } from "@/lib/spotify/types";
import { ownerStore } from "./owner-store";

const RAW = '{"error":{"status":403,"message":"Forbidden"}}';
const track = (id: string): Track => ({
  id,
  uri: `spotify:track:${id}`,
  title: id,
  artist: "Artist",
  album: "Album",
  albumImage: null,
  durationMs: 1000,
});

function scripted(refuse: "header" | "items" | "create") {
  const made: string[] = [];
  const svc = new Service(async () => "t");
  Object.assign(svc.resources, {
    playlist: async (id: string) => {
      if (refuse === "header") throw new SpotifyError(403, RAW);
      return { id, name: "Theirs", snapshot: "s0", trackCount: 2 };
    },
    // Land 71758: converge reads the target with what was left out (lane 71769 FR6), and its create answers the
    // name it sent.
    playlistTracksCounted: async () => {
      if (refuse === "items") throw new SpotifyError(403, RAW);
      return { tracks: [track("l71790fa"), track("l71790fb")], leftOut: 0 };
    },
    createPlaylist: async (name: string) => {
      if (refuse === "create") throw new SpotifyError(403, RAW);
      made.push(name);
      return { id: `l71790fnew${made.length}`, name };
    },
    addItems: async () => {},
    unfollowPlaylist: async () => {},
  });
  return { svc, made };
}

describe("71785-8: Clean on another account's playlist", () => {
  const store = ownerStore();
  beforeEach(async () => {
    vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
      throw new Error(`unscripted fetch ${String(input)}`);
    });
    await store.setLibrarySyncedAt();
    await store.storeSavedTracks([track("l71790fb")]);
  });
  afterEach(() => vi.unstubAllGlobals());

  it("a refused items read answers the sentence, nothing created", async () => {
    const { cleanPhase1 } = await import("@/lib/clean/run");
    const { svc, made } = scripted("items");
    await expect(cleanPhase1(svc, store, "l71790followed1", true)).rejects.toThrow(FORBIDDEN_PLAYLIST);
    expect(made).toEqual([]);
  });

  it("a refused header read answers the sentence", async () => {
    const { cleanPhase1 } = await import("@/lib/clean/run");
    const { svc } = scripted("header");
    await expect(cleanPhase1(svc, store, "l71790followed2", true)).rejects.toThrow(FORBIDDEN_PLAYLIST);
  });

  it("a refused create keeps Spotify's body", async () => {
    const { cleanPhase1 } = await import("@/lib/clean/run");
    const { svc } = scripted("create");
    await expect(cleanPhase1(svc, store, "l71790owned3", true)).rejects.toThrow(RAW);
  });
});
