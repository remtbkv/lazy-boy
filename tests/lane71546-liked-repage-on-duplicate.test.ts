// Lane 71546, finding 71058-2 (decided by lane 71590, DECIDED.md Q49: a duplicate id across pages
// forces the next re-page). Lane 71058's probe H: on a three-page Liked list (120 songs, pages of 50), a
// like lands after page 1 of the first sync is read and is undone after page 2, so page 2 is read shifted
// by one (old row 49 twice) and page 3 unshifted (old row 99, s20, never read). The like and its undo move
// neither the total nor the top, so before the fix the next probe matched the stamp and s20, liked the
// whole time, stayed missing until the daily re-read. The duplicate id now stamps a total no probe
// returns, so the next sync re-pages and stores the truth; the sync after that, whose read had no
// duplicate, costs the probe only. Real syncLibrary, Resources and store; scripted paginated fetch;
// Date injected.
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
let afterPage: Record<number, (() => void) | undefined> = {};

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
    if (limit !== 1) {
      likedPages++;
      const f = afterPage[offset];
      afterPage[offset] = undefined;
      f?.();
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
// 120 songs, newest first: s119 added last.
const songs = (n: number): Liked[] =>
  Array.from({ length: n }, (_, i) => ({ id: `s${n - 1 - i}`, addedAt: new Date(T0 - (i + 1) * 60_000).toISOString() }));
const Y = { id: "y", addedAt: new Date(T0 - 1000).toISOString() };

describe("lane 71546 (finding 71058-2): a duplicate id across Liked pages forces the next re-page", () => {
  it("a like after page 1 undone after page 2: the next sync re-pages and stores s20; the one after costs the probe only", async () => {
    await resetStore();
    liked = songs(120);
    const base = liked;
    // Lane 71758: lane 71812's fill reads each later page one row early (offsets 0, 49, 98), so
    // the undo is keyed to the second page's offset there.
    afterPage = { 0: () => { liked = [Y, ...base]; }, 49: () => { liked = base; } };
    vi.setSystemTime(T0);
    await sync();
    const first = await storedIds();
    // The fill (lane 71812, 71740 A5) steps back when rows moved up, so the first read stores s20
    // too: the shifted page no longer skips it (lane 71758; before, s20 waited for the re-page).
    expect(first.includes("s20")).toBe(true);
    expect(first).toEqual(base.map((l) => l.id));

    vi.setSystemTime(T0 + 60_000);
    likedPages = 0;
    await sync();
    const second = { likedPages, ids: await storedIds() };

    vi.setSystemTime(T0 + 120_000);
    likedPages = 0;
    await sync();
    const third = { likedPages, ids: await storedIds() };

    const truth = base.map((l) => l.id);
    console.log(`[71546] ${JSON.stringify({
      firstLen: first.length, secondPages: second.likedPages, missing: truth.filter((id) => !second.ids.includes(id)),
      thirdPages: third.likedPages, sig: await store.getLikedSignals(),
    })}`);
    expect(second.ids).toEqual(truth);
    // Nothing was missed, so the next sync's probe matches and reads no page (lane 71758).
    expect(second.likedPages).toBe(0);
    expect(third.likedPages).toBe(0);
    expect(third.ids).toEqual(truth);
    expect(await store.getLikedSignals()).toEqual({ total: 120, topAddedAt: base[0].addedAt });
  });
});
