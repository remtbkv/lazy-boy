// Lane 8309, finding 7898-1 (copied from audit 7898's red test). Save queue walks the device's queue
// with `next` (service.ts saveQueue), so by the time it creates the playlist the songs are gone from
// the queue and live only in `collected`. The playlist write after the walk ran on the same fast
// client as the walk (actions.ts saveQueueAction, patient=false), so a 429 there with Retry-After 30
// threw "Spotify is rate-limiting", the action answered ok:false and `collected` was dropped: no
// playlist, an empty queue. service.ts's own catch says "If we already collected the queue, that's
// the part that matters — don't lose it". The write now rides out the 429 on a patient client; the
// walk's player calls stay on the fast client.
//
// Real saveQueueAction -> getSpotify -> refreshingToken -> Service -> Resources -> HttpClient over a
// scripted player behind a stubbed fetch (the lane8055 harness); POST /me/playlists answers 429
// with Retry-After N for the first N s after its first hit, then 201.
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

// `nextLimited`: the n-th POST /me/player/next (1-based) answers one 429 with Retry-After 30 and
// does not skip; 0 = never.
function scriptedPlayer(current: string, queue: string[], createLimitedMs: number, nextLimited = 0) {
  const p = {
    playing: current as string | null,
    queue: [...queue],
    volume: 50,
    created: [] as { id: string; uris: string[] }[],
    createdAt429: 0,
    firstCreateAt: 0,
    nextCalls: 0,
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
      p.nextCalls++;
      if (p.nextCalls === nextLimited) {
        return Response.json({ error: { status: 429, message: "API rate limit exceeded" } }, { status: 429, headers: { "Retry-After": "30" } });
      }
      p.playing = p.queue.shift() ?? null;
      return new Response(null, { status: 204 });
    }
    if (method === "PUT" && path.startsWith("/me/player/")) return new Response(null, { status: 204 });
    if (method === "POST" && path === "/me/playlists") {
      if (!p.firstCreateAt) p.firstCreateAt = Date.now();
      if (Date.now() - p.firstCreateAt < createLimitedMs) {
        p.createdAt429++;
        return Response.json({ error: { status: 429, message: "API rate limit exceeded" } }, { status: 429, headers: { "Retry-After": String(Math.ceil(createLimitedMs / 1000)) } });
      }
      const id = `pl${p.created.length + 1}`;
      p.created.push({ id, uris: [] });
      return Response.json({ id }, { status: 201 });
    }
    if (method === "POST" && path.endsWith("/items")) {
      const id = path.split("/")[2];
      const body = JSON.parse(String(init?.body ?? "{}")) as { uris: string[] };
      p.created.find((c) => c.id === id)?.uris.push(...body.uris);
      return Response.json({ snapshot_id: "s" }, { status: 201 });
    }
    return new Response("unscripted", { status: 500 });
  });
  return p;
}

describe("7898-1: Save queue when the playlist write is rate-limited after the walk", () => {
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
    expect(out).toMatchObject({ ok: true, count: 30 });
    expect(p.created[0].uris).toEqual(queue);
  });

  it("control: a 10 s 429 (Retry-After 10) on the playlist create is ridden out", async () => {
    const queue = Array.from({ length: 30 }, (_, i) => uri(`q${i}`));
    const p = scriptedPlayer(uri("cur"), queue, 10_000);
    const { saveQueueAction } = await import("@/app/(app)/actions");
    const run = saveQueueAction(process.env.OWNER_UID as string);
    run.catch(() => {});
    await vi.runAllTimersAsync();
    const out = await run;
    expect(p.createdAt429).toBeGreaterThan(0);
    expect(out).toMatchObject({ ok: true, count: 30 });
    expect(p.created.flatMap((c) => c.uris)).toEqual(queue);
  });

  it("a 30 s 429 (Retry-After 30) on the playlist create still ends with the walked songs saved", async () => {
    const queue = Array.from({ length: 30 }, (_, i) => uri(`q${i}`));
    const p = scriptedPlayer(uri("cur"), queue, 30_000);
    const { saveQueueAction } = await import("@/app/(app)/actions");
    const run = saveQueueAction(process.env.OWNER_UID as string);
    run.catch(() => {});
    await vi.runAllTimersAsync();
    const out = await run;
    const leftInQueue = p.queue.filter((u) => queue.includes(u)).length;
    console.log(
      `[7898-1] outcome=${JSON.stringify(out)} create429s=${p.createdAt429} playlists=${p.created.length} ` +
        `songsSaved=${p.created.reduce((n, c) => n + c.uris.length, 0)} walkedSongsLeftInQueue=${leftInQueue} volume=${p.volume}`,
    );
    // The songs were consumed from the device's queue by the walk ...
    expect(leftInQueue).toBe(0);
    // ... so the only copy is the playlist: it must exist with every walked song.
    expect(p.createdAt429).toBeGreaterThan(0);
    expect(out).toMatchObject({ ok: true, count: 30 });
    expect(p.created.flatMap((c) => c.uris)).toEqual(queue);
  });

  it("the walk stays fast: a 429 (Retry-After 30) on a mid-walk skip stops the walk, and the songs walked so far are saved", async () => {
    const queue = Array.from({ length: 30 }, (_, i) => uri(`q${i}`));
    // next #1 lands on q0; next #6 (the skip off q4) is refused.
    const p = scriptedPlayer(uri("cur"), queue, 0, 6);
    const { saveQueueAction } = await import("@/app/(app)/actions");
    const run = saveQueueAction(process.env.OWNER_UID as string);
    run.catch(() => {});
    await vi.runAllTimersAsync();
    const out = await run;
    console.log(
      `[7898-1 walk] outcome=${JSON.stringify(out)} nextCalls=${p.nextCalls} playlists=${p.created.length} ` +
        `songsSaved=${p.created.reduce((n, c) => n + c.uris.length, 0)}`,
    );
    // A patient walk would sleep out the 429 and collect all 30; the fast walk gives up at once,
    // with no skip after the refused one.
    expect(p.nextCalls).toBe(6);
    expect(out).toMatchObject({ ok: true, count: 5 });
    expect(p.created.flatMap((c) => c.uris)).toEqual(queue.slice(0, 5));
  });
});
