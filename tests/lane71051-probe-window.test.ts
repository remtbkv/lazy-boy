// Lane 71051 probe (review of 1d00d664), landed by lane 71052 (findings 71051-1, 71051-2): from
// 1d00d664 the Liked stamp was the probe's reading, taken before the page-through; since lane 71052
// it is the page-through's own first raw page. Rows: A, a like lands between the probe and the
// page-through and is undone before the next sync; B, an empty Liked list (topAddedAt null); C, a
// like lands in the window and stays (under 1d00d664's stamp it cost one extra page-through).
// Real syncLibrary, Resources and store; scripted fetch; Date injected.
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { syncLibrary } from "@/lib/sync/library";
import { Resources } from "@/lib/spotify/resources";
import { ownerStore } from "./owner-store";
import { rawClient, resetStore } from "./adversarial/helpers";

const store = ownerStore();
type Liked = { id: string; addedAt: string };
let liked: Liked[] = [];
let likedPages = 0;
let probes = 0;
let afterProbe: (() => void) | null = null;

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
    const body = { items: liked.slice(0, limit).map((l) => ({ added_at: l.addedAt, track: raw(l) })), total: liked.length, next: null };
    if (limit === 1) {
      probes++;
      const f = afterProbe;
      afterProbe = null;
      f?.();
    } else likedPages++;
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
const sync = () => syncLibrary(new Resources("tok") as unknown as Parameters<typeof syncLibrary>[0], store);
async function storedIds(): Promise<string[]> {
  const c = await rawClient();
  const r = await c.execute("SELECT track_id FROM saved_tracks ORDER BY position");
  return r.rows.map((x) => String(x.track_id));
}
const t0 = { id: "t0", addedAt: "2026-11-30T23:00:00Z" };
const t1 = { id: "t1", addedAt: "2026-11-30T23:59:30Z" };

describe("71051 probe: the probe-to-page-through window", () => {
  it("A: a like lands after the probe and is undone before the next sync; the next sync re-reads Liked", async () => {
    await resetStore();
    liked = [t0];
    afterProbe = () => { liked = [t1, t0]; };
    vi.setSystemTime(T0);
    await sync();
    const afterFirst = await storedIds();
    liked = [t0]; // the like is undone before the next sync
    vi.setSystemTime(T0 + 60_000);
    likedPages = 0;
    probes = 0;
    await sync();
    const r = { afterFirst, afterSecond: await storedIds(), likedPages, probes, sig: await store.getLikedSignals() };
    console.log(`[71051] A ${JSON.stringify(r)}`);
    expect(r.afterSecond).toEqual(["t0"]);
  });

  it("B: an empty Liked list; the second sync costs the probe only", async () => {
    await resetStore();
    liked = [];
    vi.setSystemTime(T0);
    await sync();
    vi.setSystemTime(T0 + 60_000);
    likedPages = 0;
    probes = 0;
    await sync();
    const r = { likedPages, probes, sig: await store.getLikedSignals() };
    console.log(`[71051] B ${JSON.stringify(r)}`);
    expect({ likedPages, probes }).toEqual({ likedPages: 0, probes: 1 });
  });

  it("C: a like lands after the probe and stays; it is stored, and the next syncs cost the probe only", async () => {
    await resetStore();
    liked = [t0];
    afterProbe = () => { liked = [t1, t0]; };
    vi.setSystemTime(T0);
    await sync();
    const pages: number[] = [];
    for (const k of [1, 2]) {
      vi.setSystemTime(T0 + k * 60_000);
      likedPages = 0;
      await sync();
      pages.push(likedPages);
    }
    const r = { pages, stored: await storedIds() };
    console.log(`[71051] C ${JSON.stringify(r)}`);
    expect(r).toEqual({ pages: [0, 0], stored: ["t1", "t0"] });
  });
});
