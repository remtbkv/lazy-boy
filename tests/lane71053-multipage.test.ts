// Lane 71053 probe (review of lane 71052), rows D and E landed by lane 71056 (finding 71053-1): the
// first-page Liked stamp over a Liked list longer than one page. savedTracks stamps the first raw page's
// total (src/lib/spotify/resources.ts `if (firstTotal === null) firstTotal = total;`); stamping the last
// page's total turns row E red. D, steady state on 60 songs; E, an unlike above row 50 lands between
// page 1 and page 2 of the first sync. Row G of lane 71053's scratch file stays out (no mutant, outside
// the finding). Real syncLibrary, Resources and store; scripted paginated fetch; Date injected.
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { syncLibrary } from "@/lib/sync/library";
// Lane 71710: a Service, as syncLibrary takes, since production's Service.savedTracks takes the options alone.
import { Service } from "@/lib/spotify/service";
import { ownerStore } from "./owner-store";
import { rawClient, resetStore } from "./adversarial/helpers";

const store = ownerStore();
type Liked = { id: string; addedAt: string };
let liked: Liked[] = [];
let likedPages = 0;
let probes = 0;
let afterPage1: (() => void) | null = null;

const raw = (l: Liked) => ({
  id: l.id, name: `song ${l.id}`, uri: `spotify:track:${l.id}`, type: "track", is_local: false, duration_ms: 1000,
  artists: [{ name: `artist ${l.id}` }], album: { name: "alb", images: [] },
});

async function scriptedFetch(input: RequestInfo | URL): Promise<Response> {
  const url = new URL(String(input));
  const path = url.pathname.replace(/^\/v1/, "");
  if (path === "/me") return Response.json({ id: "me" });
  if (path === "/me/playlists") return Response.json({ items: [], total: 0, next: null });
  if (path === "/me/tracks") {
    const limit = Number(url.searchParams.get("limit"));
    const offset = Number(url.searchParams.get("offset") ?? 0);
    const end = offset + limit;
    const next = end < liked.length ? `https://api.spotify.com/v1/me/tracks?limit=${limit}&offset=${end}` : null;
    const body = {
      items: liked.slice(offset, end).map((l) => ({ added_at: l.addedAt, track: raw(l) })),
      total: liked.length,
      next,
    };
    if (limit === 1) probes++;
    else {
      likedPages++;
      if (offset === 0) {
        const f = afterPage1;
        afterPage1 = null;
        f?.();
      }
    }
    return Response.json(body);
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
const sync = () => syncLibrary(new Service("tok") as unknown as Parameters<typeof syncLibrary>[0], store);
async function storedIds(): Promise<string[]> {
  const c = await rawClient();
  // Liked order is added_at: production keeps position unread, a new row taking its index in its write (lane 71710)
  const r = await c.execute("SELECT track_id FROM saved_tracks ORDER BY added_at DESC, track_id");
  return r.rows.map((x) => String(x.track_id));
}
// 60 songs, newest first: s59 added last.
const songs = (n: number): Liked[] =>
  Array.from({ length: n }, (_, i) => ({ id: `s${n - 1 - i}`, addedAt: new Date(T0 - (i + 1) * 60_000).toISOString() }));

describe("71053 probe: first-page stamp over a multi-page Liked list", () => {
  it("D: 60 songs (first page 50 of total 60); the second sync costs the probe only", async () => {
    await resetStore();
    liked = songs(60);
    vi.setSystemTime(T0);
    await sync();
    vi.setSystemTime(T0 + 60_000);
    likedPages = 0;
    probes = 0;
    await sync();
    const r = { likedPages, probes, sig: await store.getLikedSignals(), n: (await storedIds()).length };
    console.log(`[71053] D ${JSON.stringify(r)}`);
    expect(r).toEqual({ likedPages: 0, probes: 1, sig: { total: 60, topAddedAt: liked[0].addedAt }, n: 60 });
  });

  it("E: an unlike of row 10 lands between page 1 and page 2; the next sync re-reads, the daily check stores the truth", async () => {
    await resetStore();
    liked = songs(60);
    afterPage1 = () => { liked = liked.filter((_, i) => i !== 10); };
    vi.setSystemTime(T0);
    await sync();
    const afterFirst = await storedIds();
    // Lane 71710 (converge): production's scan reads from the head and refetches only when the count
    // disagrees. The first page's stamp (total 60) makes the next sync read (one page), and the head
    // meets the store with the count right, so the truth lands at the daily full check, a refetch.
    vi.setSystemTime(T0 + 60_000);
    likedPages = 0;
    await sync();
    const nextPages = likedPages;
    vi.setSystemTime(T0 + 60_000 + 25 * 3_600_000);
    likedPages = 0;
    await sync();
    const after = await storedIds();
    const r = { firstLen: afterFirst.length, nextPages, likedPages, sig: await store.getLikedSignals(), equal: after.join() === liked.map((l) => l.id).join() };
    console.log(`[71053] E ${JSON.stringify(r)}`);
    // Lane 71805 (audit 71804 F5): likedHead measures growth from the stamped count (60), so the
    // one-row gap is seen at once: the head page and a full read of two pages, the truth stored now.
    expect(nextPages).toBe(3);
    expect(after).toEqual(liked.map((l) => l.id));
  });
});
