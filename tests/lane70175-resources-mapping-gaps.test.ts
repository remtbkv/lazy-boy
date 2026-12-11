// Lane 70175 (hand mutants over src/lib/spotify/resources.ts at 10067ca). Each case below pins a
// mapping or request a one-line mutant changed with every existing test still green, where the
// wrong answer reaches the user (finding 70175-1, parts a-e):
//   70175-1a  a playlist's count read from `items.total` (resources.ts:60), the grid's "N songs"
//   70175-1b  a playlist row's `added_at` (resources.ts:135), the "date added" sort and the store
//   70175-1c  the Liked probe's `total` (resources.ts:225), the skip test in sync/library.ts:82
//   70175-1d  an album context reads /albums/{id} (resources.ts:406), "from <album>" in history
//   70175-1e  the page sizes docs/multi-user/01c-sync.md:132-134 names (resources.ts:84, :207)
// Each passes at 10067ca and fails on its mutant (REPORT.md, "Unit 1").
//
// Resources directly over a scripted fetch (no owner: the unit-test client); the api_log write
// lands in tests/setup.ts's throwaway SQLite file. Nothing reaches Spotify.
import { afterEach, describe, expect, it, vi } from "vitest";
import { Resources } from "@/lib/spotify/resources";

type Call = { method: string; path: string; search: string };

function scripted(answer: (c: Call) => Response) {
  const calls: Call[] = [];
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const c: Call = { method: init?.method ?? "GET", path: url.pathname.replace(/^\/v1/, ""), search: url.search };
    calls.push(c);
    return answer(c);
  });
  return calls;
}

const rawTrack = (id: string) => ({
  id,
  name: `song ${id}`,
  uri: `spotify:track:${id}`,
  type: "track",
  is_local: false,
  duration_ms: 1000,
  artists: [{ name: `artist ${id}` }],
  album: { name: "alb", images: [{ url: "640" }, { url: "300" }, { url: "64" }] },
});
const page = (items: unknown[], total = items.length) => Response.json({ items, next: null, total });
// The playlist object as Spotify sends it since Feb 2026: the count under `items`, no `tracks`
// (docs/GOTCHAS.md "Response key renames").
const rawPlaylist = (id: string, total: number) => ({
  id,
  name: `list ${id}`,
  description: "",
  owner: { id: "me", display_name: "Me" },
  items: { total },
  images: [],
  public: false,
  collaborative: false,
  snapshot_id: `snap-${id}`,
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("70175-1a: a playlist's track count comes from `items.total`", () => {
  it("the library scan and the single-playlist read both carry Spotify's count", async () => {
    scripted((c) => (c.path === "/me/playlists" ? page([rawPlaylist("A", 37), rawPlaylist("B", 0)]) : Response.json(rawPlaylist("A", 37))));
    const r = new Resources("tok");
    const all = await r.myPlaylistsAll();
    const one = await r.playlist("A");
    console.log(`[70175-1a] scan=${JSON.stringify(all.map((p) => [p.id, p.trackCount]))} single=${one.trackCount}`);
    expect(all.map((p) => [p.id, p.trackCount])).toEqual([["A", 37], ["B", 0]]);
    expect(one.trackCount).toBe(37);
  });
});

describe("70175-1b: a playlist row keeps its added_at", () => {
  it("each track read from /items carries the row's added_at", async () => {
    scripted(() =>
      page([
        { item: rawTrack("x"), added_at: "2026-11-01T10:00:00Z" },
        { item: rawTrack("y"), added_at: "2026-12-01T10:00:00Z" },
      ]),
    );
    const out = await new Resources("tok").playlistTracks("P");
    console.log(`[70175-1b] addedAt=${JSON.stringify(out.map((t) => t.addedAt))}`);
    expect(out.map((t) => t.addedAt)).toEqual(["2026-11-01T10:00:00Z", "2026-12-01T10:00:00Z"]);
  });

  it("control: Liked Songs keep theirs too (savedTracks, the line next to it)", async () => {
    scripted(() => page([{ track: rawTrack("z"), added_at: "2026-12-05T10:00:00Z" }]));
    expect((await new Resources("tok").savedTracks()).map((t) => t.addedAt)).toEqual(["2026-12-05T10:00:00Z"]);
  });
});

describe("70175-1c: the Liked Songs probe reports Spotify's total, not the one-item page", () => {
  it("1,234 liked songs read as 1,234, so an unlike of an older song changes the probe", async () => {
    scripted(() => page([{ track: rawTrack("new"), added_at: "2026-12-02T00:00:00Z" }], 1234));
    const head = await new Resources("tok").savedTracksHead();
    console.log(`[70175-1c] head=${JSON.stringify(head)}`);
    expect(head).toEqual({ total: 1234, topAddedAt: "2026-12-02T00:00:00Z" });
  });
});

describe("70175-1d: an album context is named from /albums/{id}", () => {
  it("spotify:album:AL reads /albums/AL and answers the album's name", async () => {
    const calls = scripted((c) => (c.path === "/albums/AL" ? Response.json({ name: "The Album" }) : new Response("not found", { status: 404 })));
    const r = new Resources("tok");
    const got = await r.contextName("spotify:album:AL");
    console.log(`[70175-1d] got=${JSON.stringify(got)} calls=${JSON.stringify(calls.map((c) => c.path))}`);
    expect(got).toEqual({ name: "The Album", type: "album" });
    expect(calls.map((c) => c.path)).toEqual(["/albums/AL"]);
  });

  it("control: playlist and artist contexts read their own endpoints", async () => {
    const calls = scripted((c) => Response.json({ name: c.path }));
    const r = new Resources("tok");
    await r.contextName("spotify:playlist:PL");
    await r.contextName("spotify:artist:AR");
    expect(calls.map((c) => c.path + c.search)).toEqual(["/playlists/PL?fields=name", "/artists/AR"]);
  });
});

describe("70175-1e: page sizes (docs/multi-user/01c-sync.md:132-134)", () => {
  it("the library scan pages playlists at 50, Liked Songs at 50, playlist items at 100", async () => {
    const calls = scripted(() => page([]));
    const r = new Resources("tok");
    await r.myPlaylistsAll();
    await r.savedTracks();
    await r.playlistTracks("P1");
    console.log(`[70175-1e] firstPages=${JSON.stringify(calls.map((c) => c.path + c.search))}`);
    expect(calls.map((c) => c.path + c.search)).toEqual([
      "/me/playlists?limit=50",
      "/me/tracks?limit=50",
      "/playlists/P1/items?limit=100",
    ]);
  });
});
