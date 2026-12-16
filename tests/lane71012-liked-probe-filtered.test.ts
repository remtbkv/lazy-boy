// Lane 71012, finding 71012-1: syncLibrary's Liked probe compares Spotify's raw `total` and item 0's
// added_at (resources.ts savedTracksHead) against the signals storeSavedTracks stamped, at 90fdc039
// (before 1d00d664), from the NORMALIZED list (db.ts: liked_total = tracks.length, liked_top_added_at =
// tracks[0].addedAt). An item normTrack drops (a local file here) made the two disagree forever, so
// every sync paged all of Liked Songs again, against library.ts:14-16 "Liked Songs (only re-fetched when
// the cheap count/newest-added probe shifts) ... a steady-state run usually costs that sweep + a
// one-item Liked probe and nothing else". 1d00d664 stamped the probe's raw reading instead; lane 71052
// stamps the page-through's own first raw page (finding 71051-1). Shrunk from the seeded simulation
// (lane71012-sync-library-sim.test.ts, P8, in lane 71012's folder
// /Users/remtbkv/.claude/broke/scratch/backfill/71012_lazyboy_sync_library_snapshot_gate_seeded_simulation/tests/,
// not in the repo; seed 20261215 case 0 is row "below the top"). Real syncLibrary, Resources and store;
// scripted fetch; Date injected.
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { syncLibrary } from "@/lib/sync/library";
import { Resources } from "@/lib/spotify/resources";
import { ownerStore } from "./owner-store";
import { resetStore } from "./adversarial/helpers";

const store = ownerStore();
type Liked = { id: string | null; addedAt: string };
let liked: Liked[] = [];
let likedPages = 0;
let probes = 0;

const raw = (l: Liked) =>
  l.id
    ? { id: l.id, name: `song ${l.id}`, uri: `spotify:track:${l.id}`, type: "track", is_local: false, duration_ms: 1000,
        artists: [{ name: `artist ${l.id}` }], album: { name: "alb", images: [] } }
    : { id: null, name: "a local file", uri: "spotify:local:a:b:c:1", type: "track", is_local: true, duration_ms: 1000,
        artists: [{ name: "Local" }], album: { name: "", images: [] } };

async function scriptedFetch(input: RequestInfo | URL): Promise<Response> {
  const url = new URL(String(input));
  const path = url.pathname.replace(/^\/v1/, "");
  if (path === "/me") return Response.json({ id: "me" });
  if (path === "/me/playlists") return Response.json({ items: [], total: 0, next: null });
  if (path === "/me/tracks") {
    const limit = Number(url.searchParams.get("limit"));
    if (limit === 1) probes++;
    else likedPages++;
    return Response.json({ items: liked.slice(0, limit).map((l) => ({ added_at: l.addedAt, track: raw(l) })), total: liked.length, next: null });
  }
  return new Response("{}", { status: 404 });
}

beforeAll(() => {
  vi.stubGlobal("fetch", scriptedFetch);
  vi.useFakeTimers({ toFake: ["Date"] });
});
afterAll(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const T0 = Date.parse("2026-12-01T00:00:00Z");
async function secondSyncLikedPages(list: Liked[]): Promise<{ likedPages: number; probes: number; sig: unknown }> {
  await resetStore();
  liked = list;
  vi.setSystemTime(T0);
  await syncLibrary(new Resources("tok") as unknown as Parameters<typeof syncLibrary>[0], store);
  vi.setSystemTime(T0 + 60_000); // one minute later, nothing changed on Spotify
  likedPages = 0;
  probes = 0;
  await syncLibrary(new Resources("tok") as unknown as Parameters<typeof syncLibrary>[0], store);
  return { likedPages, probes, sig: await store.getLikedSignals() };
}

describe("71012-1: an unchanged Liked list holding an item the normalizer drops is not paged again", () => {
  it("control: Liked = [t0]; the second sync costs the probe only", async () => {
    const r = await secondSyncLikedPages([{ id: "t0", addedAt: "2026-11-30T23:59:00Z" }]);
    expect({ likedPages: r.likedPages, probes: r.probes }).toEqual({ likedPages: 0, probes: 1 });
  });

  it("shortest: Liked = [a local file]", async () => {
    const r = await secondSyncLikedPages([{ id: null, addedAt: "2026-11-30T23:59:00Z" }]);
    console.log(`[71012-1] shortest ${JSON.stringify(r)}`);
    expect({ likedPages: r.likedPages, probes: r.probes }).toEqual({ likedPages: 0, probes: 1 });
  });

  it("below the top: Liked = [t0, a local file] (the count arm)", async () => {
    const r = await secondSyncLikedPages([
      { id: "t0", addedAt: "2026-11-30T23:59:00Z" },
      { id: null, addedAt: "2026-11-30T23:56:24Z" },
    ]);
    console.log(`[71012-1] below-top ${JSON.stringify(r)}`);
    expect({ likedPages: r.likedPages, probes: r.probes }).toEqual({ likedPages: 0, probes: 1 });
  });

  it("at the top: Liked = [a local file, t0] (both arms)", async () => {
    const r = await secondSyncLikedPages([
      { id: null, addedAt: "2026-11-30T23:59:00Z" },
      { id: "t0", addedAt: "2026-11-30T23:56:24Z" },
    ]);
    console.log(`[71012-1] at-top ${JSON.stringify(r)}`);
    expect({ likedPages: r.likedPages, probes: r.probes }).toEqual({ likedPages: 0, probes: 1 });
  });
});
