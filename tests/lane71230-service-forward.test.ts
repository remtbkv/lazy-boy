// Lane 71230 kill test for mutant S1: src/lib/spotify/service.ts:109-111 forwards savedTracks' arguments
// (48a94fcb). Every production syncLibrary caller hands it a Service (spotifyClient: actions.ts:237,
// cron/sync/route.ts:32, playlists-sync.ts:95, clean/run.ts:55 and :117), but the 71051 and 71053 rows sync a
// bare Resources, so a forwarder that drops `onHead` passed every test and brought 71051-1 back in production.
// Row A of tests/lane71051-probe-window.test.ts, synced through a Service. Real syncLibrary, Service and
// store; scripted fetch; Date injected. ZERO network.
// Landed by lane 71264 for finding 71230-1 (the Service forwarder of 48a94fcb's 71051-1 fix had no test).
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { syncLibrary } from "@/lib/sync/library";
import { Service } from "@/lib/spotify/service";
import { ownerStore } from "./owner-store";
import { rawClient, resetStore } from "./adversarial/helpers";

const store = ownerStore();
type Liked = { id: string; addedAt: string };
let liked: Liked[] = [];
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
      const f = afterProbe;
      afterProbe = null;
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
  const r = await c.execute("SELECT track_id FROM saved_tracks ORDER BY position");
  return r.rows.map((x) => String(x.track_id));
}
const t0 = { id: "t0", addedAt: "2026-11-30T23:00:00Z" };
const t1 = { id: "t1", addedAt: "2026-11-30T23:59:30Z" };

describe("lane 71230: Service.savedTracks forwards onHead (mutant S1)", () => {
  it("Service.savedTracks reports the page-through's first raw page to onHead", async () => {
    liked = [t1, t0];
    let head: unknown = null;
    // production's Service.savedTracks takes the options alone (lane 71710; main forwarded Resources' args)
    await new Service("tok").savedTracks({ onHead: (h) => { head = h; } });
    expect(head).toEqual({ total: 2, topAddedAt: t1.addedAt });
  });

  it("71051 row A through a Service: a like after the probe, undone before the next sync, is re-read", async () => {
    await resetStore();
    liked = [t0];
    afterProbe = () => { liked = [t1, t0]; };
    vi.setSystemTime(T0);
    await sync();
    liked = [t0];
    vi.setSystemTime(T0 + 60_000);
    await sync();
    expect(await storedIds()).toEqual(["t0"]);
  });
});
