// Lane 70181 (findings 70125-5 and 70125-8, ported from lane 70125's merge probes). Merge's write:
// FEATURES.md section 3, "concatenated **in order**, with duplicates removed by `(artist, title)`.
// First occurrence wins." No Merge test read the uris the merge wrote (they count playlists and read
// the toast), so writing the sources in reverse order, or writing the duplicates, passed every test.
// Save diff (createFromUris) must wait for its add, or saveCompareDiffAction answers ok over an
// empty playlist. Service with its Resources stubbed, as tests/save-queue.test.ts does; zero
// network, no store.
import { describe, expect, it } from "vitest";
import { Service } from "@/lib/spotify/service";
import type { Track } from "@/lib/spotify/types";

const track = (id: string, title: string, artist: string): Track => ({
  id,
  uri: `spotify:track:${id}`,
  title,
  artist,
  album: "al",
  albumImage: null,
  durationMs: 1,
});

function scripted(sources: Record<string, { name: string; tracks: Track[] }>) {
  const s = { written: [] as string[][], created: [] as string[] };
  const svc = new Service(async () => "t");
  Object.assign(svc.resources, {
    playlist: async (id: string) => ({ id, name: sources[id].name }),
    playlistTracks: async (id: string) => sources[id].tracks,
    // Merge reads through playlistTracksCounted since 71769 (71740 For Rem 6).
    playlistTracksCounted: async (id: string) => ({ tracks: sources[id].tracks, leftOut: 0 }),
    createPlaylist: async (name: string) => {
      s.created.push(name);
      return { id: "new1", name };
    },
    addItems: async (_id: string, uris: string[]) => {
      s.written.push(uris);
    },
  });
  return { svc, s };
}

describe("lane 70181 merge probes", () => {
  it("writes the sources in the order picked, each song once, the first copy kept (70125-5)", async () => {
    // The same song under two track ids (a single and its album version, GOTCHAS relinking):
    // A's copy comes first, so A's id is the one written.
    const { svc, s } = scripted({
      A: { name: "Road trip", tracks: [track("a1", "One", "X"), track("dupA", "Shared", "Y")] },
      B: { name: "Gym", tracks: [track("dupB", "shared", "y"), track("b1", "Two", "Z")] },
    });
    const r = await svc.mergePlaylists(["A", "B"]);
    expect(s.written).toEqual([["spotify:track:a1", "spotify:track:dupA", "spotify:track:b1"]]);
    expect(r).toEqual({ id: "new1", name: "Road trip + Gym", count: 3, leftOut: 0 });
  });

  it("Save diff (createFromUris) fails when its add fails, not a success toast over an empty playlist (70125-8)", async () => {
    // saveCompareDiffAction answers ok with r.count once createFromUris resolves.
    const { svc, s } = scripted({});
    Object.assign(svc.resources, {
      addItems: async () => {
        throw new Error("add refused");
      },
    });
    await expect(svc.createFromUris("AAA minus BBB", ["spotify:track:k1"])).rejects.toThrow("add refused");
    expect(s.created).toEqual(["AAA minus BBB"]);
  });

  it("control: Save diff writes the uris it was given and answers their count", async () => {
    const { svc, s } = scripted({});
    const uris = ["spotify:track:k1", "spotify:track:k2"];
    const r = await svc.createFromUris("AAA minus BBB", uris);
    expect(s.written).toEqual([uris]);
    expect(r).toEqual({ id: "new1", name: "AAA minus BBB", count: 2 });
  });
});
