// Lane 70702, a defect found during the hand-mutant pass over src/lib/ai/describe-run.ts.
// describe-run.ts:157 at 89cb7ab1 (inside `run`) said "Each read at most once per preview." Since 89cb7ab1,
// runRule calls `run` a second time when the probe misses a picked song, and each `run` builds
// its own memo, so one preview reads Liked Songs (and each named playlist, and the playlist grid)
// twice. Neither is a cached payload: both are live store reads (db.ts getLikedForDescribe,
// getPlaylistTracks), so the second read returns what the first did, and its rows are counted
// again in rowsRead (the describe_playlist ledger line).
// Known answer: one preview, Liked Songs read once, the named playlist read once, whether or not
// the probe missed. Stub loaders only: no store, no network, no model.
// Lane 70758 (fix): runRule holds one memo across both runs; this file also pins the playlist
// grid read once.
import { describe, expect, it, vi } from "vitest";
import type { DescribeLoaders } from "@/lib/ai/describe-run";
import type { DescribeRule } from "@/lib/ai/rule";
import type { DescribeTrackRow, LibraryIndex } from "@/lib/db";

vi.mock("next/server", () => ({ after: () => {} }));
const { runRule } = await import("@/lib/ai/describe-run");

const ARTIST = "Quill Arden 70702";
const row = (title: string): DescribeTrackRow => ({
  uri: `spotify:track:${title.replace(/\W/g, "")}`,
  title,
  artist: ARTIST,
  album: null,
  durationMs: 200_000,
});
const lib: LibraryIndex = {
  images: [],
  albums: [],
  playlists: [],
  tracks: [
    ["Tin Lantern", ARTIST, -1, -1, []],
    ["Gone Song", ARTIST, -1, -1, []],
  ],
};

function counting() {
  const calls = { liked: 0, playlistTracks: 0, playlists: 0, library: 0 };
  const loaders: DescribeLoaders = {
    playlists: async () => (calls.playlists++, [{ id: "p1", name: "Gym 70702" }]),
    playlistTracks: async () => (calls.playlistTracks++, [row("Tin Lantern"), row("Gone Song")]),
    liked: async () => (calls.liked++, [row("Tin Lantern"), row("Gone Song")]),
    library: async () => (calls.library++, lib),
    history: async () => ({ images: [], albums: [], sources: [], tracks: [], plays: [] }),
    // "Gone Song" is in the payload but no tracks row holds it: the probe misses, fresh or not.
    tracksByIdentity: async (keys) =>
      [row("Tin Lantern")].filter((r) => keys.some((k) => k.name.toLowerCase() === r.title.toLowerCase())),
    rowsRead: () => 0,
  };
  return { loaders, calls };
}

describe("70702 a preview that reruns reads Liked Songs and a named playlist once", () => {
  const rule: DescribeRule = {
    source: { kind: "library" },
    filters: [
      { type: "liked", in: true },
      { type: "playlist", name: "Gym 70702", in: true },
    ],
    limit: 100,
  };

  it("control: the probe misses, so the library payload is read twice (cached, then fresh)", async () => {
    const { loaders, calls } = counting();
    const r = await runRule(rule, loaders, { offsetMin: 0 });
    expect(r.ok && { count: r.count, uris: r.uris }).toEqual({ count: 1, uris: [row("Tin Lantern").uri] });
    expect(calls.library).toBe(2);
  });

  it("Liked Songs and the named playlist: one read each in the one preview", async () => {
    const { loaders, calls } = counting();
    await runRule(rule, loaders, { offsetMin: 0 });
    console.log(`lane70702 reads in one preview: ${JSON.stringify(calls)}`);
    expect({ liked: calls.liked, playlistTracks: calls.playlistTracks }).toEqual({ liked: 1, playlistTracks: 1 });
  });

  it("the playlist grid: one read in the one preview", async () => {
    const { loaders, calls } = counting();
    await runRule(rule, loaders, { offsetMin: 0 });
    expect(calls.playlists).toBe(1);
  });
});
