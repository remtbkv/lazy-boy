// Lane 70290, "Describe a playlist": the executor (invariant 2's second half). A validated rule runs
// as ordinary reads over the user's own store, through fixed reads with bound parameters; the
// names the user typed are matched by code (lib/filter.ts's fuzzy match, han-folded). Known answers
// over a synthetic store (invented names only), on the throwaway SQLite file from tests/setup.ts.
import { beforeAll, describe, expect, it, vi } from "vitest";
import { ownerStore } from "./owner-store";
import type { Track } from "@/lib/spotify";
import type { DescribeRule } from "@/lib/ai/rule";

vi.mock("next/server", () => ({ after: () => {} }));

const { runRule, storeLoaders } = await import("@/lib/ai/describe-run");

const T = (id: string, title: string, artist: string, album: string, sec: number): Track => ({
  id,
  title,
  artist,
  uri: `spotify:track:${id}`,
  album,
  albumImage: null,
  durationMs: sec * 1000,
});
const A = T("d70290a", "Paper Lanterns", "Kalinda Vos", "Lantern Days", 420);
const B = T("d70290b", "Slow River", "Kalinda Vos", "Lantern Days", 200);
const C = T("d70290c", "Neon Hallway", "Otto Brenn", "Halls", 380);
const D = T("d70290d", "Quiet Static", "Mira Okafor", "Static", 180);
const E = T("d70290e", "Long Road Home", "Otto Brenn", "Halls", 500);
const F = T("d70290f", "Wide Open Sky", "Mira Okafor", "Static", 390);
const G = T("d70290g", "Late Hour", "Otto Brenn", "Halls", 240);

const play = (t: Track, playedAt: string, ctx: string | null = null) => ({
  trackId: t.id,
  name: t.title,
  artist: t.artist,
  uri: t.uri,
  album: t.album ?? null,
  albumImage: null,
  durationMs: t.durationMs ?? null,
  playedAt,
  contextType: ctx ? "playlist" : null,
  contextUri: ctx ? `spotify:playlist:${ctx}` : null,
});

beforeAll(async () => {
  const s = ownerStore();
  await s.storePlaylists(
    [
      { id: "pl70290gym", name: "Gym Rotation", ownerId: "me70290", image: null, trackCount: 2 },
      { id: "pl70290gx", name: "Gym Extra", ownerId: "me70290", image: null, trackCount: 1 },
      { id: "pl70290run", name: "Morning Run", ownerId: "me70290", image: null, trackCount: 2 },
    ],
    "me70290",
  );
  await s.storePlaylistTracks("pl70290gym", [B, D]);
  await s.storePlaylistTracks("pl70290gx", [D]);
  await s.storePlaylistTracks("pl70290run", [A, C]);
  await s.storeSavedTracks([A, C, D, E, F]);
  await s.recordContexts([{ uri: "spotify:playlist:pl70290run", name: "Morning Run", type: "playlist" }]);
  // Hours apart, so no play reads as a skip (the 40% rule needs the gap to the previous play).
  await s.recordPlays([
    play(F, "2025-08-10T12:00:00.000Z"),
    play(D, "2025-09-10T12:00:00.000Z"),
    play(A, "2026-03-15T12:00:00.000Z"),
    play(B, "2026-10-05T12:00:00.000Z"),
    play(A, "2026-10-07T12:00:00.000Z"),
    play(C, "2026-10-08T12:00:00.000Z", "pl70290run"),
    play(C, "2026-10-09T12:00:00.000Z", "pl70290run"),
    play(B, "2026-10-10T12:00:00.000Z"),
    play(B, "2026-10-20T12:00:00.000Z"),
    // 9 PM on Oct 31 at UTC-5: October to the user, November in UTC.
    play(G, "2026-11-01T02:00:00.000Z"),
  ]);
});

async function run(rule: DescribeRule, offsetMin = 0, maxDurationProbe?: number) {
  return runRule(rule, storeLoaders(ownerStore()), { offsetMin, maxDurationProbe });
}
const titles = (r: Awaited<ReturnType<typeof run>>) => (r.ok ? r.rows.map((x) => x.title) : r.error);

const OCTOBER = { type: "plays", min: 1, from: "2026-10-01", to: "2026-10-31" } as const;

describe("70290 runRule: known answers over a synthetic store", () => {
  it("history, played in October, not in Gym, most played first", async () => {
    const r = await run({
      source: { kind: "history" },
      filters: [OCTOBER, { type: "playlist", name: "gym rotation", in: false }],
      sort: { by: "plays", order: "desc" },
      limit: 50,
    });
    expect(titles(r)).toEqual(["Neon Hallway", "Paper Lanterns"]);
    expect(r.ok && r.rows.map((x) => x.plays)).toEqual([2, 1]);
    expect(r.ok && r.uris).toEqual([C.uri, A.uri]);
    expect(r.ok && r.count).toBe(2);
  });

  it("the window is the user's day: 9 PM Oct 31 at UTC-5 is October", async () => {
    const rule: DescribeRule = { source: { kind: "history" }, filters: [OCTOBER], sort: { by: "title", order: "asc" }, limit: 50 };
    expect(titles(await run(rule, 0))).not.toContain("Late Hour");
    expect(titles(await run(rule, -300))).toContain("Late Hour");
  });

  it("liked songs over 6 minutes not played this year, in Liked order", async () => {
    const r = await run({
      source: { kind: "liked" },
      filters: [
        { type: "duration", min_seconds: 360 },
        { type: "plays", max: 0, from: "2026-01-01" },
      ],
      limit: 100,
    });
    expect(titles(r)).toEqual(["Long Road Home", "Wide Open Sky"]);
    expect(r.ok && r.uris).toEqual([E.uri, F.uri]);
  });

  it("the whole library by artist text, sorted by title", async () => {
    const r = await run({
      source: { kind: "library" },
      filters: [{ type: "text", field: "artist", match: "contains", value: "otto" }],
      sort: { by: "title", order: "asc" },
      limit: 100,
    });
    // Late Hour was only played, never saved or added: not library.
    expect(titles(r)).toEqual(["Long Road Home", "Neon Hallway"]);
    expect(r.ok && r.uris).toEqual([E.uri, C.uri]);
  });

  it("first played in October", async () => {
    const r = await run({
      source: { kind: "history" },
      filters: [{ type: "first_played", from: "2026-10-01", to: "2026-10-31" }],
      sort: { by: "title", order: "asc" },
      limit: 100,
    });
    expect(titles(r)).toEqual(["Neon Hallway", "Slow River"]);
  });

  it("last played on or before a day, never-played songs excluded", async () => {
    const r = await run({
      source: { kind: "liked" },
      filters: [{ type: "last_played", to: "2025-12-31" }],
      sort: { by: "last_played", order: "desc" },
      limit: 100,
    });
    expect(titles(r)).toEqual(["Quiet Static", "Wide Open Sky"]);
  });

  it("plays from a context the user named (the From column)", async () => {
    const r = await run({
      source: { kind: "history" },
      filters: [{ type: "plays", min: 1, context: "morning run" }],
      limit: 100,
    });
    expect(titles(r)).toEqual(["Neon Hallway"]);
  });

  it("a named playlist as the source, in its own order; membership filters by identity", async () => {
    const r = await run({
      source: { kind: "playlist", name: "rotation" },
      filters: [{ type: "liked", in: true }],
      limit: 100,
    });
    expect(titles(r)).toEqual(["Quiet Static"]);
    expect(r.ok && r.playlistNames).toEqual({ rotation: "Gym Rotation" });
  });

  it("an ambiguous or unknown playlist name is a plain error naming the candidates", async () => {
    const amb = await run({ source: { kind: "playlist", name: "gym" }, filters: [], limit: 10 });
    expect(amb.ok).toBe(false);
    expect(!amb.ok && amb.error).toMatch(/Gym Rotation/);
    expect(!amb.ok && amb.error).toMatch(/Gym Extra/);
    const none = await run({ source: { kind: "liked" }, filters: [{ type: "playlist", name: "zumba", in: true }], limit: 10 });
    expect(none).toEqual({ ok: false, error: "No playlist matches “zumba”." });
  });

  it("the limit cuts the list but not the count", async () => {
    const r = await run({ source: { kind: "history" }, filters: [], sort: { by: "plays", order: "desc" }, limit: 1 });
    expect(r.ok && r.count).toBe(6);
    expect(titles(r)).toEqual(["Slow River"]);
    expect(r.ok && r.uris).toEqual([B.uri]);
  });

  it("history songs resolve to a uri through the identity probe", async () => {
    const r = await run({
      source: { kind: "history" },
      filters: [{ type: "text", field: "title", match: "contains", value: "late" }],
      limit: 10,
    }, -300);
    expect(r.ok && r.uris).toEqual([G.uri]);
  });

  it("a duration filter over more songs than the probe cap is refused in plain words", async () => {
    const r = await run(
      { source: { kind: "library" }, filters: [{ type: "duration", max_seconds: 300 }], limit: 10 },
      0,
      0,
    );
    expect(r.ok).toBe(false);
    expect(!r.ok && r.error).toMatch(/Too many songs to check lengths for/);
  });

  it("charges what it read: the loaders count their rows for the ledger", async () => {
    const loaders = storeLoaders(ownerStore());
    await runRule({ source: { kind: "liked" }, filters: [], limit: 10 }, loaders, { offsetMin: 0 });
    expect(loaders.rowsRead()).toBe(5);
  });
});
