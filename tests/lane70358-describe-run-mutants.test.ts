// Lane 70358, a hand-mutant pass over src/lib/ai/describe-run.ts: one case per one-line mutant that
// every describe test let through (ids D.. in the lane's REPORT.md). Each case is green at local main
// and red on its mutant. The store is stubbed: runRule gets DescribeLoaders built here from invented
// rows (storeLoaders gets a stub UserStore), so no SQLite file, no Spotify and no model is reached; a
// fetch stub throws, so a case that reached the network would fail.
import { beforeAll, describe, expect, it, vi } from "vitest";
import type { DescribeTrackRow, HistoryIndex, LibraryIndex, UserStore } from "@/lib/db";
import type { DescribeRule } from "@/lib/ai/rule";
import { runRule, storeLoaders, type DescribeLoaders } from "@/lib/ai/describe-run";

beforeAll(() => {
  vi.stubGlobal("fetch", () => {
    throw new Error("lane70358: no network in an executor test");
  });
});

/** The UTC epoch minute of a day's start plus `h` hours and `m` minutes (offset 0). */
const at = (day: string, h = 0, m = 0) => {
  const [y, mo, d] = day.split("-").map(Number);
  return Date.UTC(y, mo - 1, d) / 60_000 + h * 60 + m;
};

const row = (n: string, title: string, artist: string, sec: number | null, album: string | null = null): DescribeTrackRow => ({
  uri: `spotify:track:r70358${n}`,
  title,
  artist,
  album,
  durationMs: sec === null ? null : sec * 1000,
});

type Stub = {
  playlists?: { id: string; name: string }[];
  tracks?: Record<string, DescribeTrackRow[]>;
  liked?: DescribeTrackRow[];
  library?: LibraryIndex;
  history?: HistoryIndex;
  probe?: DescribeTrackRow[];
};
const EMPTY_HISTORY: HistoryIndex = { images: [], albums: [], sources: [], tracks: [], plays: [] };

function loaders(s: Stub): DescribeLoaders & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    playlists: async () => (calls.push("playlists"), s.playlists ?? []),
    playlistTracks: async (id) => (calls.push(`pl:${id}`), s.tracks?.[id] ?? []),
    liked: async () => (calls.push("liked"), s.liked ?? []),
    library: async () => (calls.push("library"), s.library ?? { images: [], albums: [], playlists: [], tracks: [] }),
    history: async () => (calls.push("history"), s.history ?? EMPTY_HISTORY),
    tracksByIdentity: async (keys) => {
      calls.push(`probe:${keys.length}`);
      const want = new Set(keys.map((k) => `${k.artist.toLowerCase()}\n${k.name.toLowerCase()}`));
      return (s.probe ?? []).filter((r) => want.has(`${r.artist.toLowerCase()}\n${r.title.toLowerCase()}`));
    },
    rowsRead: () => 0,
  };
}

async function run(rule: Partial<DescribeRule>, s: Stub, maxDurationProbe?: number) {
  return runRule({ filters: [], limit: 100, source: { kind: "liked" }, ...rule }, loaders(s), { offsetMin: 0, maxDurationProbe });
}
const titles = (r: Awaited<ReturnType<typeof run>>) => (r.ok ? r.rows.map((x) => x.title) : r.error);

// One history: three songs, plays by [track, minute, source, catalog?].
const H = (plays: HistoryIndex["plays"], tracks?: HistoryIndex["tracks"], sources: string[] = []): HistoryIndex => ({
  images: [],
  albums: ["Lantern Days"],
  sources,
  tracks: tracks ?? [
    ["Paper Lanterns", "Kalinda Vos", -1, 0, 420_000],
    ["Slow River", "Kalinda Vos", -1, 0, 200_000],
    ["Neon Hallway", "Otto Brenn", -1, -1, 380_000],
  ],
  plays,
});

describe("70358 resolving the user's playlist words", () => {
  it("two playlists with the exact name are refused, not the first one picked (D01)", async () => {
    const r = await run({ source: { kind: "playlist", name: "gym" } }, {
      playlists: [
        { id: "p1", name: "Gym" },
        { id: "p2", name: "gym" },
      ],
    });
    expect(r).toEqual({ ok: false, error: "2 playlists are named “gym”. Rename one, then try again." });
  });

  it("among fuzzy matches, the one holding the words contiguously wins (D02)", async () => {
    const r = await run({ source: { kind: "playlist", name: "run mix" } }, {
      playlists: [
        { id: "p1", name: "Mix for the Run" },
        { id: "p2", name: "Morning Run Mix" },
      ],
      tracks: { p2: [row("a", "Paper Lanterns", "Kalinda Vos", 420)] },
    });
    expect(r.ok && r.playlistNames).toEqual({ "run mix": "Morning Run Mix" });
  });
});

describe("70358 which plays count", () => {
  it("a catalog (backfill) play never counts (D03)", async () => {
    const r = await run({ source: { kind: "history" }, filters: [{ type: "plays", min: 1 }] }, {
      history: H([[0, at("2026-10-05", 12)], [1, at("2026-10-05", 13), -1, 1]]),
      probe: [row("a", "Paper Lanterns", "Kalinda Vos", 420), row("b", "Slow River", "Kalinda Vos", 200)],
    });
    expect(titles(r)).toEqual(["Paper Lanterns"]);
  });

  it("the window holds its first minute and its last, not the next day's first (D04, D05, D21)", async () => {
    const day = { type: "plays", min: 1, from: "2026-10-05", to: "2026-10-05" } as const;
    const s = {
      history: H([
        [0, at("2026-10-05", 0, 0)], // the first minute of the day
        [1, at("2026-10-05", 23, 59)], // the last minute of the day
        [2, at("2026-10-06", 0, 0)], // the next day's first minute
      ]),
      probe: [row("a", "Paper Lanterns", "Kalinda Vos", 420), row("b", "Slow River", "Kalinda Vos", 200), row("c", "Neon Hallway", "Otto Brenn", 380)],
    };
    const r = await run({ source: { kind: "history" }, filters: [day], sort: { by: "title", order: "asc" } }, s);
    expect(titles(r)).toEqual(["Paper Lanterns", "Slow River"]);
  });

  it("last played on a day does not take the next day's first minute (D09)", async () => {
    const r = await run({ source: { kind: "history" }, filters: [{ type: "last_played", to: "2026-10-05" }] }, {
      history: H([[0, at("2026-10-06", 0, 0)], [1, at("2026-10-05", 22)]]),
      probe: [row("a", "Paper Lanterns", "Kalinda Vos", 420), row("b", "Slow River", "Kalinda Vos", 200)],
    });
    expect(titles(r)).toEqual(["Slow River"]);
  });

  it("a From context matches a part of the play's label, as the executor's header says (D06)", async () => {
    const r = await run({ source: { kind: "history" }, filters: [{ type: "plays", min: 1, context: "run" }] }, {
      history: H([[0, at("2026-10-05", 12), 0], [1, at("2026-10-05", 13), 1]], undefined, ["Morning Run", "Gym"]),
      probe: [row("a", "Paper Lanterns", "Kalinda Vos", 420)],
    });
    expect(titles(r)).toEqual(["Paper Lanterns"]);
  });

  it("a first played filter over Liked Songs reads the history (D10)", async () => {
    const r = await run({ source: { kind: "liked" }, filters: [{ type: "first_played", from: "2026-10-01" }] }, {
      liked: [row("a", "Paper Lanterns", "Kalinda Vos", 420), row("b", "Slow River", "Kalinda Vos", 200)],
      history: H([[1, at("2026-10-05", 12)], [0, at("2025-01-05", 12)]]),
    });
    expect(titles(r)).toEqual(["Slow River"]);
  });

  it("a song played under another capitalization of its artist is the same song (D19)", async () => {
    const r = await run({ source: { kind: "liked" }, filters: [{ type: "plays", min: 1 }] }, {
      liked: [row("a", "Paper Lanterns", "Kalinda Vos", 420)],
      history: H([[0, at("2026-10-05", 12)]], [["Paper Lanterns", "KALINDA VOS", -1, 0, 420_000]]),
    });
    expect(titles(r)).toEqual(["Paper Lanterns"]);
  });
});

describe("70358 text filters", () => {
  const liked = [
    row("a", "Paper Lanterns", "Kalinda Vos", 420, "Lantern Days"),
    row("c", "Neon Hallway", "Otto Brenn", 380, "Halls"),
  ];
  it("'excludes' leaves the matching songs out (D07)", async () => {
    const r = await run({ filters: [{ type: "text", field: "artist", match: "excludes", value: "otto" }] }, { liked });
    expect(titles(r)).toEqual(["Paper Lanterns"]);
  });

  it("an album filter reads the album, not the title (D08)", async () => {
    const r = await run({ filters: [{ type: "text", field: "album", match: "contains", value: "halls" }] }, { liked });
    expect(titles(r)).toEqual(["Neon Hallway"]);
  });
});

describe("70358 lengths and the probe bound", () => {
  it("a length filter whose songs all have a length probes nothing and is not refused at cap 0 (D12, D13)", async () => {
    const r = await run(
      { filters: [{ type: "duration", min_seconds: 300 }] },
      { liked: [row("a", "Paper Lanterns", "Kalinda Vos", 420), row("b", "Slow River", "Kalinda Vos", 200)] },
      0,
    );
    expect(titles(r)).toEqual(["Paper Lanterns"]);
  });

  it("the history payload's lengths count before the cap: 2 of 3 library songs known, cap 1 (D23)", async () => {
    const library: LibraryIndex = {
      images: [],
      albums: [],
      playlists: [],
      tracks: [
        ["Paper Lanterns", "Kalinda Vos", -1, -1, []],
        ["Slow River", "Kalinda Vos", -1, -1, []],
        ["Quiet Static", "Mira Okafor", -1, -1, []],
      ],
    };
    const r = await run(
      { source: { kind: "library" }, filters: [{ type: "duration", min_seconds: 300 }] },
      { library, history: H([]), probe: [row("a", "Paper Lanterns", "Kalinda Vos", 420), row("q", "Quiet Static", "Mira Okafor", 180)] },
      1,
    );
    expect(titles(r)).toEqual(["Paper Lanterns"]);
  });

  it("a length exactly at the bound is in, at either end (D14, D15)", async () => {
    const liked = [row("a", "Six Flat", "Kalinda Vos", 360), row("b", "Five Flat", "Kalinda Vos", 300)];
    expect(titles(await run({ filters: [{ type: "duration", min_seconds: 360 }] }, { liked }))).toEqual(["Six Flat"]);
    expect(titles(await run({ filters: [{ type: "duration", max_seconds: 300 }] }, { liked }))).toEqual(["Five Flat"]);
  });

  it("a song whose length nobody knows is not 'at most 5 minutes' (D16)", async () => {
    const liked = [row("a", "No Length", "Kalinda Vos", null), row("b", "Five Flat", "Kalinda Vos", 300)];
    expect(titles(await run({ filters: [{ type: "duration", max_seconds: 300 }] }, { liked }))).toEqual(["Five Flat"]);
  });
});

describe("70358 sort, counts and rows", () => {
  const liked = [row("a", "Paper Lanterns", "Kalinda Vos", 420), row("b", "Slow River", "Kalinda Vos", 200), row("c", "Neon Hallway", "Otto Brenn", 380)];
  const history = H([[1, at("2026-10-05", 12)], [1, at("2026-10-04", 12)], [0, at("2026-09-01", 12)]]);

  it("sorting Liked Songs by plays reads the history and puts the most played first (D11)", async () => {
    const r = await run({ sort: { by: "plays", order: "desc" } }, { liked, history });
    expect(titles(r)).toEqual(["Slow River", "Paper Lanterns", "Neon Hallway"]);
  });

  it("songs with no first play sort last, in both orders (D17)", async () => {
    const asc = await run({ sort: { by: "first_played", order: "asc" } }, { liked, history });
    expect(titles(asc)).toEqual(["Paper Lanterns", "Slow River", "Neon Hallway"]);
    const desc = await run({ sort: { by: "first_played", order: "desc" } }, { liked, history });
    expect(titles(desc)).toEqual(["Slow River", "Paper Lanterns", "Neon Hallway"]);
  });

  it("a never-played song shows 0 plays once the history was read (D22)", async () => {
    const r = await run({ sort: { by: "last_played", order: "desc" } }, { liked, history });
    expect(r.ok && r.rows.map((x) => [x.title, x.plays])).toEqual([
      ["Slow River", 2],
      ["Paper Lanterns", 1],
      ["Neon Hallway", 0],
    ]);
  });

  it("one song held twice in the source (two ids, one identity) is one row and counted once (D18)", async () => {
    const r = await run({}, { liked: [row("a", "Paper Lanterns", "Kalinda Vos", 420), row("a2", "paper lanterns", "Kalinda Vos", 420)] });
    expect(r.ok && r.count).toBe(1);
    expect(r.ok && r.uris).toEqual(["spotify:track:r70358a"]);
  });

  it("storeLoaders drops a playlist row with no uri (a local file), so the count holds only playable songs (D20)", async () => {
    const store = {
      getStoredPlaylists: async () => [{ id: "p1", name: "Gym Rotation" }],
      getPlaylistTracks: async () => [
        { uri: "spotify:track:r70358a", title: "Paper Lanterns", artist: "Kalinda Vos", album: null, durationMs: 420_000 },
        { uri: null, title: "Local Demo", artist: "Kalinda Vos", album: null, durationMs: 100_000 },
      ],
      getTracksByIdentity: async () => [],
    } as unknown as UserStore;
    const r = await runRule({ source: { kind: "playlist", name: "gym rotation" }, filters: [], limit: 100 }, storeLoaders(store), {
      offsetMin: 0,
    });
    expect(r.ok && r.count).toBe(1);
    expect(titles(r)).toEqual(["Paper Lanterns"]);
  });
});
