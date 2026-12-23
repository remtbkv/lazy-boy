// Lane 71071: case 71016-1 of lane 71016's fixed-seed cases (shrunk from LIB_TOTAL seed 71016 of
// tests/lane71016-service-props.test.ts, 2000 cases). Service with its Resources stubbed, as
// tests/save-queue.test.ts does; zero network, no store.
import { describe, expect, it } from "vitest";
import { Service } from "@/lib/spotify/service";
import type { Track } from "@/lib/spotify/types";

const uri = (id: string) => `spotify:track:${id}`;

describe("lane 71016 fixed-seed cases", () => {
  // 71016-1. service.ts:127 "Rough total for the progress bar: liked + sum of playlist counts."
  // Shrunk from LIB_TOTAL seed 71016: two liked songs, no playlists. Before lane 71071 it reported (2, 1).
  it("71016-1: libraryTracks' progress total counts Liked Songs' length, and the bar ends at it", async () => {
    const t = (id: string, artist: string, title: string): Track => ({ id, artist, title, uri: uri(id) });
    const svc = new Service(async () => "t");
    Object.assign(svc.resources, {
      me: async () => ({ id: "me", displayName: "me", image: null }),
      myPlaylists: async () => [],
      savedTracks: async () => [t("t22", "ANN", "Four"), t("t48", "Dee Dee", "ONE")],
      playlistTracks: async () => [],
    });
    const progress: [number, number][] = [];
    await svc.libraryTracks(undefined, (a, b) => progress.push([a, b]));
    expect(progress).toEqual([[2, 2]]);
  });
});
