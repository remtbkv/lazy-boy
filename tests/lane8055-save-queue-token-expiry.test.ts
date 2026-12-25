// Lane 8055, finding 8024-2 (lane 8024's token and session audit; its test copied here, the red case
// moved up to the action). saveQueueAction ran the walk on getSpotify()'s fixed access token
// (session.ts), which the jwt callback hands out with as little as 60 s left (token-core.ts isFresh).
// The walk mutes the device first (service.ts saveQueue) and can run past a minute (a 300 ms sleep
// per skip, a 10 s pause at MAX-7, up to MAX+5 skips). When the token dies mid-walk, every later
// call answers 401: the walk's catch keeps what it collected, the finally's volume restore 401s and
// is swallowed, so the device is left at volume 0 and the playlist create throws the 401.
// The fix runs the walk on actions.ts's refreshingToken getter, as clean does.
//
// Real saveQueueAction -> getSpotify -> refreshingToken -> Service -> Resources -> HttpClient; a
// scripted Spotify player behind a stubbed fetch, whose bearer "t-old" starts answering 401 after a
// fixed number of calls or at a fixed time (the token's expiry). @/lib/auth is a token store that
// behaves like token-core: the gate's read returns the stored token, getValidAccessTokenFor rotates
// it once fewer than 60 s remain.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Service } from "@/lib/spotify/service";

const tok = vi.hoisted(() => ({ access: "t-old", expiresAt: 0, rotations: 0 }));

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
  return {
    signIn: async () => {},
    signOut: async () => {},
    spotifyAccessTokenFor: async () => ({ uid: ownerUid(), accessToken: tok.access }),
    // getSpotify reads through this one since 8024-5 (lane 8074).
    readSpotifyAccessToken: async () => ({ uid: ownerUid(), accessToken: tok.access }),
    getValidAccessTokenFor: async () => {
      if (Date.now() >= tok.expiresAt - 60_000) {
        tok.access = "t-new";
        tok.expiresAt = Date.now() + 3_600_000;
        tok.rotations++;
      }
      return { uid: ownerUid(), accessToken: tok.access };
    },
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

// `oldExpiresAt` (ms since epoch) expires "t-old" by the clock; `latencyMs` is each call's round trip.
function scriptedSpotify(
  current: string,
  queue: string[],
  expireAfterCalls: number,
  opts: { oldExpiresAt?: number; latencyMs?: number } = {},
) {
  const p = { playing: current as string | null, queue: [...queue], volume: 50, calls: 0, unauthorized: 0 };
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    const method = init?.method ?? "GET";
    const bearer = new Headers(init?.headers).get("authorization");
    if (opts.latencyMs) await new Promise((r) => setTimeout(r, opts.latencyMs));
    p.calls++;
    if (
      bearer === "Bearer t-old" &&
      (p.calls > expireAfterCalls || (opts.oldExpiresAt !== undefined && Date.now() >= opts.oldExpiresAt))
    ) {
      p.unauthorized++;
      return Response.json({ error: { status: 401, message: "The access token expired" } }, { status: 401 });
    }
    const path = url.pathname.replace("/v1", "");
    if (method === "GET" && path === "/me/player") {
      return p.playing
        ? Response.json({ is_playing: true, progress_ms: 42_000, item: rawTrack(p.playing), device: { volume_percent: p.volume } })
        : new Response(null, { status: 204 });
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
    if (method === "POST" && path === "/me/playlists") return Response.json({ id: "pl1" });
    if (method === "POST" && path.endsWith("/items")) return Response.json({ snapshot_id: "s" });
    return new Response("unscripted", { status: 500 });
  });
  return p;
}

describe("8024-2: saveQueue when the access token expires mid-walk", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("control: a token that lives through the walk restores the volume", async () => {
    const p = scriptedSpotify(uri("cur"), Array.from({ length: 30 }, (_, i) => uri(`q${i}`)), Infinity);
    const run = new Service("t-old").saveQueue();
    await vi.runAllTimersAsync();
    expect((await run).count).toBe(30);
    expect(p.volume).toBe(50);
  });

  it("Save queue started on a token with 61 s left saves the whole queue and puts the volume back", async () => {
    vi.setSystemTime(new Date("2026-12-03T21:00:00Z"));
    tok.access = "t-old";
    tok.expiresAt = Date.now() + 61_000;
    tok.rotations = 0;
    const p = scriptedSpotify(uri("cur"), Array.from({ length: 100 }, (_, i) => uri(`q${i}`)), Infinity, {
      oldExpiresAt: tok.expiresAt,
      latencyMs: 200,
    });
    const started = Date.now();
    const { saveQueueAction } = await import("@/app/(app)/actions");
    const run = saveQueueAction(process.env.OWNER_UID as string);
    run.catch(() => {});
    await vi.runAllTimersAsync();
    const out = await run;
    console.log(
      `[8024-2 action] outcome=${JSON.stringify(out).slice(0, 160)} walk=${Math.round((Date.now() - started) / 1000)}s ` +
        `volume=${p.volume} 401s=${p.unauthorized} rotations=${tok.rotations} playing=${p.playing}`,
    );
    expect(p.volume).toBe(50);
    expect(p.unauthorized).toBe(0);
    expect(out).toMatchObject({ ok: true, count: 100 });
  });
});
