// Lane 70702 (hand mutants over src/lib/ai/describe-run.ts after 89cb7ab1): which payload read the
// rerun and the cached fast path ask the store for. storeLoaders passes the payload's version on
// the first run (the cached fast path) and null on the rerun (a fresh read, db.ts getLibraryIndex);
// the rerun reads every payload it needs fresh, the length step's history read included.
// Known answer: probe hits → only versioned reads; probe miss → the rerun's reads are all null.
// Stub store and stub loaders only: no store file, no network, no model.
import { describe, expect, it, vi } from "vitest";
import type { DescribeLoaders } from "@/lib/ai/describe-run";
import type { DescribeRule } from "@/lib/ai/rule";
import type { DescribeTrackRow, HistoryIndex, LibraryIndex, UserStore } from "@/lib/db";

vi.mock("next/server", () => ({ after: () => {} }));
const { runRule, storeLoaders } = await import("@/lib/ai/describe-run");

const EMPTY_LIB: LibraryIndex = { images: [], albums: [], playlists: [], tracks: [] };
const EMPTY_HIS: HistoryIndex = { images: [], albums: [], sources: [], tracks: [], plays: [] };

describe("70702 storeLoaders: the cached read carries the version, the fresh read null", () => {
  const stubStore = () => {
    const lib: (string | null)[] = [];
    const his: (string | null)[] = [];
    const store = {
      getLibraryIndexVersion: async () => "lib-v7",
      getHistoryIndexVersion: async () => "his-v9",
      getLibraryIndex: async (v: string | null) => (lib.push(v), EMPTY_LIB),
      getHistoryIndex: async (v: string | null) => (his.push(v), EMPTY_HIS),
    } as unknown as UserStore;
    return { store, lib, his };
  };

  it("library: not fresh reads on its version, fresh reads null", async () => {
    const { store, lib } = stubStore();
    const l = storeLoaders(store);
    await l.library(false);
    await l.library(true);
    expect(lib).toEqual(["lib-v7", null]);
  });

  it("history: not fresh reads on its version, fresh reads null", async () => {
    const { store, his } = stubStore();
    const l = storeLoaders(store);
    await l.history(false);
    await l.history(true);
    expect(his).toEqual(["his-v9", null]);
  });
});

describe("70702 the rerun's length step reads the history fresh", () => {
  const ARTIST = "Quill Arden 70702";
  const row = (title: string): DescribeTrackRow => ({
    uri: `spotify:track:${title.replace(/\W/g, "")}`,
    title,
    artist: ARTIST,
    album: null,
    durationMs: 400_000,
  });

  it("a library length filter whose picked song misses: both history reads, cached then fresh", async () => {
    const lib: LibraryIndex = {
      images: [],
      albums: [],
      playlists: [],
      tracks: [
        ["Tin Lantern", ARTIST, -1, -1, []],
        ["Gone Song", ARTIST, -1, -1, []],
      ],
    };
    const his: HistoryIndex = {
      images: [],
      albums: [],
      sources: [],
      tracks: [
        ["Tin Lantern", ARTIST, -1, -1, 400_000],
        ["Gone Song", ARTIST, -1, -1, 400_000],
      ],
      plays: [],
    };
    const historyFresh: (boolean | undefined)[] = [];
    const loaders: DescribeLoaders = {
      playlists: async () => [],
      playlistTracks: async () => [],
      liked: async () => [],
      library: async () => lib,
      history: async (f) => (historyFresh.push(f), his),
      tracksByIdentity: async (keys) =>
        [row("Tin Lantern")].filter((r) => keys.some((k) => k.name.toLowerCase() === r.title.toLowerCase())),
      rowsRead: () => 0,
    };
    const rule: DescribeRule = { source: { kind: "library" }, filters: [{ type: "duration", min_seconds: 360 }], limit: 100 };
    const r = await runRule(rule, loaders, { offsetMin: 0 });
    expect(r.ok && { count: r.count, uris: r.uris }).toEqual({ count: 1, uris: [row("Tin Lantern").uri] });
    expect(historyFresh.map(Boolean)).toEqual([false, true]);
  });
});

// describe-run.ts:9 "Reads, and only those the rule needs" and :371 "A uri for every picked song":
// the uri probe asks for the picked songs only, never the matches past the limit (each probed
// identity is a counted `tracks` read, the describe_playlist ledger line).
describe("70702 the uri probe reads only the picked songs", () => {
  it("a library rule matching 5 songs with limit 2 probes 2 identities", async () => {
    const ARTIST = "Quill Arden 70702";
    const titles = ["One", "Two", "Three", "Four", "Five"];
    const lib: LibraryIndex = { images: [], albums: [], playlists: [], tracks: titles.map((t): LibraryIndex["tracks"][number] => [t, ARTIST, -1, -1, []]) };
    const asked: string[] = [];
    const loaders: DescribeLoaders = {
      playlists: async () => [],
      playlistTracks: async () => [],
      liked: async () => [],
      library: async () => lib,
      history: async () => EMPTY_HIS,
      tracksByIdentity: async (keys) => {
        asked.push(...keys.map((k) => k.name));
        return keys.map((k) => ({ uri: `spotify:track:${k.name}`, title: k.name, artist: ARTIST, album: null, durationMs: 200_000 }));
      },
      rowsRead: () => 0,
    };
    const r = await runRule({ source: { kind: "library" }, filters: [], limit: 2 }, loaders, { offsetMin: 0 });
    expect(r.ok && { count: r.count, uris: r.uris }).toEqual({ count: 5, uris: ["spotify:track:One", "spotify:track:Two"] });
    expect(asked).toEqual(["One", "Two"]);
  });
});

// fillFromProbe (describe-run.ts:396-410) "Fill a uri and a length onto each song": the length
// step probes Liked or playlist songs of unknown length, and db.ts getTracksByIdentity says "an
// identity can return several rows (Spotify's re-issues)". A song that came with its own uri
// keeps it; the probe only fills what is missing.
describe("70702 the length probe keeps the source row's own uri", () => {
  it("a Liked song of unknown length, its identity held by a re-issue too: Create gets the Liked uri", async () => {
    const ARTIST = "Quill Arden 70702";
    const likedRow: DescribeTrackRow = { uri: "spotify:track:likedA", title: "Tin Lantern", artist: ARTIST, album: null, durationMs: null };
    const reissue: DescribeTrackRow = { uri: "spotify:track:reissueB", title: "Tin Lantern", artist: ARTIST, album: "Deluxe", durationMs: 400_000 };
    const loaders: DescribeLoaders = {
      playlists: async () => [],
      playlistTracks: async () => [],
      liked: async () => [likedRow],
      library: async () => EMPTY_LIB,
      history: async () => EMPTY_HIS,
      tracksByIdentity: async () => [reissue, likedRow],
      rowsRead: () => 0,
    };
    const rule: DescribeRule = { source: { kind: "liked" }, filters: [{ type: "duration", min_seconds: 360 }], limit: 100 };
    const r = await runRule(rule, loaders, { offsetMin: 0 });
    expect(r.ok && { count: r.count, uris: r.uris, ms: r.rows[0]?.durationMs }).toEqual({
      count: 1,
      uris: ["spotify:track:likedA"],
      ms: 400_000,
    });
  });
});
