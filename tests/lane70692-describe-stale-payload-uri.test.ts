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
// Copied unchanged by lane 70692 (the fix) from lane 70645's lane70645-describe-stale-payload-uri.test.ts.
import { beforeAll, describe, expect, it, vi } from "vitest";
import { ownerStore } from "./owner-store";
import type { Track } from "@/lib/spotify";
import type { DescribeRule } from "@/lib/ai/rule";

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
