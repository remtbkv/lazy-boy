// Lane 70645, finding 70645-1: a preview over a cached search payload counts a song it cannot
// create. The library payload is versioned on meta.library_seq, which an in-place re-tag of a
// track does not move (db.ts getLibraryIndexVersion's STALENESS BOUND), and the history payload
// on the slow marker (up to 10 min late). describe-run.ts fills each payload song's uri by an
// identity probe on the payload's (artist, title); after a re-tag the probe looks up the old
// title, finds no `tracks` row, and the song stays in `count` but leaves `uris`
// (describe-run.ts:344-349). Known answer: one matching song in the user's library, so the
// preview's uris hold its one uri (the route's own contract, route.ts:24 "the uris cover every
// picked song, up to the rule's limit").
//
// next/cache is the faithful stub (tests/stubs/next-cache-faithful.ts), so the payload caches key
// and hold values the way Next's unstable_cache does. Invented names only.
// The 70645-1 cases are copied unchanged by lane 70692 (the fix) from lane 70645's
// lane70645-describe-stale-payload-uri.test.ts; the "70692" cases at the end are the fix's own.
import { beforeAll, describe, expect, it, vi } from "vitest";
import { ownerStore } from "./owner-store";
import type { Track } from "@/lib/spotify";
import type { DescribeRule } from "@/lib/ai/rule";
import type { DescribeLoaders } from "@/lib/ai/describe-run";
import type { DescribeTrackRow, LibraryIndex } from "@/lib/db";

vi.mock("next/server", () => ({ after: () => {} }));
vi.mock("next/cache", () => import("./stubs/next-cache-faithful"));

const { runRule, storeLoaders } = await import("@/lib/ai/describe-run");

const T = (id: string, title: string): Track => ({
  id,
  title,
  artist: "Quill Arden 70645",
  uri: `spotify:track:${id}`,
  album: "Harbor 70645",
  albumImage: null,
  durationMs: 200_000,
});
const L = T("q70645lib", "Glass Pier");
const H = T("q70645his", "Salt Wind");

const play = (t: Track, playedAt: string) => ({
  trackId: t.id,
  name: t.title,
  artist: t.artist,
  uri: t.uri,
  album: t.album ?? null,
  albumImage: null,
  durationMs: t.durationMs ?? null,
  playedAt,
  contextType: null,
  contextUri: null,
});

const byArtist = (source: DescribeRule["source"]): DescribeRule => ({
  source,
  filters: [{ type: "text", field: "artist", match: "contains", value: "Quill Arden 70645" }],
  limit: 100,
});
const run = (rule: DescribeRule) => runRule(rule, storeLoaders(ownerStore()), { offsetMin: 0 });

beforeAll(async () => {
  const s = ownerStore();
  await s.storeSavedTracks([L]);
  await s.recordPlays([play(H, "2026-11-02T12:00:00.000Z")]);
});

describe("70645-1: a re-tagged track under a cached payload", () => {
  it("library source: the one matching liked song keeps its uri after a re-tag", async () => {
    const before = await run(byArtist({ kind: "library" }));
    expect(before.ok && before.uris).toEqual([L.uri]); // control: warm cache, uri found

    // Spotify re-tags the song; a play sync writes the new title onto the same tracks row.
    await ownerStore().recordPlays([play({ ...L, title: "Glass Pier (Remastered)" }, "2026-11-03T12:00:00.000Z")]);

    const after = await run(byArtist({ kind: "library" }));
    expect(after.ok).toBe(true);
    if (!after.ok) return;
    // Every counted song can be created: count 1, so one uri.
    expect({ count: after.count, uris: after.uris }).toEqual({ count: 1, uris: [L.uri] });
  });

  it("history source: the one played song keeps its uri after a re-tag inside the slow marker's 10 min", async () => {
    const before = await run(byArtist({ kind: "history" }));
    expect(before.ok && before.uris).toContain(H.uri); // control

    await ownerStore().recordPlays([play({ ...H, title: "Salt Wind (Live)" }, "2026-11-04T12:00:00.000Z")]);

    const after = await run(byArtist({ kind: "history" }));
    expect(after.ok).toBe(true);
    if (!after.ok) return;
    expect(after.uris.length).toBe(after.count);
    expect(after.uris).toContain(H.uri);
  });
});

// Lane 70692's own cases, on stub loaders (no store): the fix reruns over fresh payloads only on a
// probe miss, and a song still unresolved after that leaves the count with its row.
describe("70692: the rerun over fresh payloads", () => {
  const payload = (titles: string[]): LibraryIndex => ({
    images: [],
    albums: [],
    playlists: [],
    tracks: titles.map((t): LibraryIndex["tracks"][number] => [t, "Quill Arden 70692", -1, -1, []]),
  });
  const stub = (lib: LibraryIndex, probe: DescribeTrackRow[]) => {
    const fresh: (boolean | undefined)[] = [];
    const loaders: DescribeLoaders = {
      playlists: async () => [],
      playlistTracks: async () => [],
      liked: async () => [],
      library: async (f) => (fresh.push(f), lib),
      history: async () => ({ images: [], albums: [], sources: [], tracks: [], plays: [] }),
      tracksByIdentity: async (keys) =>
        probe.filter((r) => keys.some((k) => k.name.toLowerCase() === r.title.toLowerCase())),
      rowsRead: () => 0,
    };
    return { loaders, fresh };
  };
  const row = (title: string): DescribeTrackRow => ({
    uri: `spotify:track:${title.replace(/\W/g, "")}`,
    title,
    artist: "Quill Arden 70692",
    album: null,
    durationMs: 200_000,
  });
  const rule: DescribeRule = { source: { kind: "library" }, filters: [], limit: 100 };

  it("control: every picked song resolves, so the cached payload is read once and never fresh", async () => {
    const { loaders, fresh } = stub(payload(["Tin Lantern"]), [row("Tin Lantern")]);
    const r = await runRule(rule, loaders, { offsetMin: 0 });
    expect(r.ok && { count: r.count, uris: r.uris }).toEqual({ count: 1, uris: [row("Tin Lantern").uri] });
    expect(fresh.map(Boolean)).toEqual([false]);
  });

  it("a song no tracks row holds even fresh is out of the count and the rows", async () => {
    const { loaders, fresh } = stub(payload(["Tin Lantern", "Gone Song"]), [row("Tin Lantern")]);
    const r = await runRule(rule, loaders, { offsetMin: 0 });
    expect(r.ok && { count: r.count, rows: r.rows.length, uris: r.uris }).toEqual({
      count: 1,
      rows: 1,
      uris: [row("Tin Lantern").uri],
    });
    expect(fresh.map(Boolean)).toEqual([false, true]);
  });
});
