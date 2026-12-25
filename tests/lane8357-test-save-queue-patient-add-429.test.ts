// Lane 8357, finding 8313-4 (review lane 8313 of da60be0, lane 8309, finding 7898-1). Save queue walks
// the device's queue with `next` (service.ts saveQueue), so after the walk the songs live only in
// `collected`. da60be0 moved BOTH writes after the walk, createPlaylist and addItems, onto the patient
// client, but lane 8309's and 8316's tests rate-limit only the create: with the add back on the fast
// client (`this.resources.addItems(created.id, ...)`) every suite passed, while a 429 with Retry-After 30
// on the add threw "Spotify is rate-limiting", the action answered ok:false, and the user was left with
// an empty playlist and an emptied queue. This holds the add on a client that waits the 429 out.
//
// Real saveQueueAction -> getSpotify -> refreshingToken -> Service -> Resources -> HttpClient over a
// scripted player behind a stubbed fetch (the lane8309 harness); POST /playlists/{id}/items answers
// 429 with Retry-After 30 for the first 30 s after its first hit, then 201.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("next/server", () => ({ after: () => {} }));
vi.mock("next/navigation", () => ({
  unstable_rethrow: () => {},
  redirect: () => {
    throw new Error("REDIRECT /login");
  },
}));
vi.mock("@/lib/require-user", async () => {
  const { ownerUid } = await import("./owner-store");
  return { requireActionUser: async () => ({ uid: ownerUid(), admin: true }) };
});
vi.mock("@/lib/auth", async () => {
  const { ownerUid } = await import("./owner-store");
  const t = () => ({ uid: ownerUid(), accessToken: "t" });
  return {
    signIn: async () => {},
    signOut: async () => {},
    spotifyAccessTokenFor: async () => t(),
    readSpotifyAccessToken: async () => t(),
    getValidAccessTokenFor: async () => t(),
  };
});

const uri = (id: string) => `spotify:track:${id}`;
const rawTrack = (u: string) => ({
  id: u.split(":")[2],
  uri: u,
  name: u,
  artists: [{ name: "artist" }],
  album: { name: "al", images: [] },
  duration_ms: 200_000,
  type: "track",
});

// `addLimitedMs`: POST /playlists/{id}/items answers 429 (Retry-After 30) for this long after its
// first hit; 0 = never.
function scriptedPlayer(current: string, queue: string[], addLimitedMs: number) {
  const p = {
    playing: current as string | null,
    queue: [...queue],
    volume: 50,
    created: [] as { id: string; uris: string[] }[],
    firstAddAt: 0,
    add429s: 0,
  };
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    const method = init?.method ?? "GET";
    const path = url.pathname.replace("/v1", "");
    if (method === "GET" && path === "/me/player") {
      return p.playing
        ? Response.json({ is_playing: true, progress_ms: 42_000, item: rawTrack(p.playing), device: { volume_percent: p.volume } })
        : new Response(null, { status: 204 });
    }
    if (method === "GET" && path === "/me/player/currently-playing") {
      return p.playing ? Response.json({ is_playing: true, progress_ms: 0, item: rawTrack(p.playing) }) : new Response(null, { status: 204 });
    }
    if (method === "PUT" && path === "/me/player/volume") {
      p.volume = Number(url.searchParams.get("volume_percent"));
      return new Response(null, { status: 204 });
    }
    if (method === "POST" && path === "/me/player/queue") {
      p.queue.push(url.searchParams.get("uri")!);
      return new Response(null, { status: 204 });
    }
    if (method === "POST" && path === "/me/player/next") {
      p.playing = p.queue.shift() ?? null;
      return new Response(null, { status: 204 });
    }
    if (method === "PUT" && path.startsWith("/me/player/")) return new Response(null, { status: 204 });
    if (method === "POST" && path === "/me/playlists") {
      const id = `pl${p.created.length + 1}`;
      p.created.push({ id, uris: [] });
      return Response.json({ id }, { status: 201 });
    }
    if (method === "POST" && path.endsWith("/items")) {
      if (!p.firstAddAt) p.firstAddAt = Date.now();
      if (Date.now() - p.firstAddAt < addLimitedMs) {
        p.add429s++;
        return Response.json({ error: { status: 429, message: "API rate limit exceeded" } }, { status: 429, headers: { "Retry-After": "30" } });
      }
      const id = path.split("/")[2];
      const body = JSON.parse(String(init?.body ?? "{}")) as { uris: string[] };
      p.created.find((c) => c.id === id)?.uris.push(...body.uris);
      return Response.json({ snapshot_id: "s" }, { status: 201 });
    }
    return new Response("unscripted", { status: 500 });
  });
  return p;
}

describe("8313-4: Save queue's add after the walk under a 429", () => {
  // client.ts's shared 429 cooldown is module state that outlives a test: each test's fake clock
  // starts an hour past where the last one stopped, so one test's cooldown never reaches the next.
  let clock = Date.now();
  beforeEach(() => vi.useFakeTimers({ now: clock + 3_600_000 }));
  afterEach(() => {
    clock = Date.now();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("control: no 429 saves all 30 walked songs", async () => {
    const queue = Array.from({ length: 30 }, (_, i) => uri(`q${i}`));
    const p = scriptedPlayer(uri("cur"), queue, 0);
    const { saveQueueAction } = await import("@/app/(app)/actions");
    const run = saveQueueAction(process.env.OWNER_UID as string);
    run.catch(() => {});
    await vi.runAllTimersAsync();
    const out = await run;
    expect(p.add429s).toBe(0);
    expect(out).toMatchObject({ ok: true, count: 30 });
    expect(p.created.flatMap((c) => c.uris)).toEqual(queue);
  });

  it("a 30 s 429 (Retry-After 30) on the add still saves every walked song", async () => {
    const queue = Array.from({ length: 30 }, (_, i) => uri(`q${i}`));
    const p = scriptedPlayer(uri("cur"), queue, 30_000);
    const { saveQueueAction } = await import("@/app/(app)/actions");
    const run = saveQueueAction(process.env.OWNER_UID as string);
    run.catch(() => {});
    await vi.runAllTimersAsync();
    const out = await run;
    console.log(
      `[8313-4] outcome=${JSON.stringify(out)} add429s=${p.add429s} playlists=${p.created.length} ` +
        `songsSaved=${p.created.reduce((n, c) => n + c.uris.length, 0)}`,
    );
    expect(p.add429s).toBeGreaterThan(0);
    expect(out).toMatchObject({ ok: true, count: 30 });
    expect(p.created).toHaveLength(1);
    expect(p.created[0].uris).toEqual(queue);
  });
});
