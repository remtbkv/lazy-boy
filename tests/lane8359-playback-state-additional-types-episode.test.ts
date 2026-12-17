// Lane 8359, finding 8318-1 (review lane 8318 of 7b32862, lane 8315, finding 7909-1). Save queue's walk
// reads resources.playbackState(), which sent plain `/me/player`. Spotify's Get Playback State reference:
// `additional_types` is "A comma-separated list of item types that your client supports besides the
// default `track` type", and `item` "Can be `null`". So a client that does not list `episode` reads no
// item while an episode plays, the walk read null at a queued episode and stopped there, as before
// 7b32862: only the songs before it were saved and the episode was seeked to the old song's position.
// Lane 8315's scripted Spotify returned the episode whatever the query, so its tests passed anyway.
// This scripted Spotify hides an episode unless the query lists it. playbackState now asks for episodes.
//
// Real spotifyClient -> Service -> Resources -> HttpClient behind a stubbed fetch (the lane8315
// harness); the store side is tests/setup.ts's throwaway SQLite file. Nothing reaches Spotify.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const uri = (id: string) => `spotify:track:${id}`;
const EPISODE = "spotify:episode:5ep0dE";

type Raw = Record<string, unknown>;

function rawFor(u: string): Raw {
  if (u.startsWith("spotify:episode:")) {
    return { id: u.split(":")[2], uri: u, name: "Episode 12", type: "episode", duration_ms: 3_000_000 };
  }
  const id = u.split(":")[2];
  return {
    id,
    uri: u,
    name: `song ${id}`,
    type: "track",
    is_local: false,
    duration_ms: 180_000,
    artists: [{ name: `artist ${id}` }],
    album: { name: "alb", images: [{ url: "640" }, { url: "300" }, { url: "64" }] },
  };
}

// Finding 71366-1, lane 71381: under load a test that timed out left its walk running, and that walk's
// playlist write reached the NEXT test's stub (saved = x, y, x, y). Each walk now sends its own token
// and each stub answers only that token, so a leftover walk can never touch a later test's player.
let walks = 0;

function scriptedSpotify(opts: { current: string; queue: string[]; context?: string[]; token: string }) {
  const p = {
    playing: opts.current as string | null,
    queue: [...opts.queue],
    context: [...(opts.context ?? [])],
    volume: 50,
    seeks: [] as { uri: string | null; ms: number }[],
    saved: [] as string[],
    playerQueries: [] as string[],
  };
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    const path = url.pathname.replace(/^\/v1/, "");
    const auth = (init?.headers as Record<string, string> | undefined)?.Authorization;
    if (auth !== `Bearer ${opts.token}`) return new Response(`another test's walk`, { status: 500 });
    const ok = () => new Response(null, { status: 204 });
    if (method === "GET" && path === "/me/player") {
      p.playerQueries.push(url.search);
      if (!p.playing) return new Response(null, { status: 204 });
      // Spotify's default: an episode is not an item type the client declared, so no item.
      const types = (url.searchParams.get("additional_types") ?? "").split(",");
      const isEpisode = p.playing.startsWith("spotify:episode:");
      const hidden = isEpisode && !types.includes("episode");
      return Response.json({
        is_playing: true,
        progress_ms: 42_000,
        item: hidden ? null : rawFor(p.playing),
        currently_playing_type: isEpisode ? "episode" : "track",
        device: { volume_percent: p.volume, is_private_session: false },
        context: null,
      });
    }
    if (method === "POST" && path === "/me/player/queue") {
      p.queue.push(url.searchParams.get("uri")!);
      return ok();
    }
    if (method === "POST" && path === "/me/player/next") {
      p.playing = p.queue.shift() ?? p.context.shift() ?? null;
      return ok();
    }
    if (method === "PUT" && path === "/me/player/play") return ok();
    if (method === "PUT" && path === "/me/player/seek") {
      p.seeks.push({ uri: p.playing, ms: Number(url.searchParams.get("position_ms")) });
      return ok();
    }
    if (method === "PUT" && path === "/me/player/volume") {
      p.volume = Number(url.searchParams.get("volume_percent"));
      return ok();
    }
    if (method === "POST" && path === "/me/playlists") return Response.json({ id: "pl1" }, { status: 201 });
    if (method === "POST" && path === "/playlists/pl1/items") {
      const body = JSON.parse(String(init?.body)) as { uris: string[] };
      p.saved.push(...body.uris);
      return Response.json({ snapshot_id: "s" }, { status: 201 });
    }
    return new Response(`unscripted ${method} ${path}`, { status: 500 });
  });
  return p;
}

async function freshService(token: string) {
  vi.resetModules();
  const mod = await import("@/lib/spotify");
  const { ownerUid } = await import("./owner-store");
  const owner = ownerUid();
  return mod.spotifyClient(owner, { uid: owner, accessToken: token }, false, "sim");
}

async function settle<T>(pr: Promise<T>): Promise<{ ok: true; v: T } | { ok: false; e: unknown }> {
  const out = pr.then((v) => ({ ok: true as const, v }), (e) => ({ ok: false as const, e }));
  await vi.runAllTimersAsync();
  return out;
}

async function walk(current: string, queue: string[]) {
  const token = `test-token-${++walks}`;
  const p = scriptedSpotify({ current, queue, context: [uri("z1")], token });
  const sp = await freshService(token);
  const r = await settle(sp.saveQueue());
  console.log(
    `[8359] current=${current} queue=${JSON.stringify(queue)} outcome=${JSON.stringify(r.ok ? r.v : String((r as { e: unknown }).e))} saved=${JSON.stringify(p.saved)} playing=${p.playing} queueLeft=${JSON.stringify(p.queue)} seeks=${JSON.stringify(p.seeks)} playerQueries=${JSON.stringify([...new Set(p.playerQueries)])}`,
  );
  return { p, r };
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("8318-1: Save queue sees a podcast episode only if /me/player is asked for episodes", () => {
  it("queue [x, EPISODE, y] under Spotify's track-only default: x and y are saved and playback lands back", async () => {
    const C = uri("cur");
    const { p, r } = await walk(C, [uri("x"), EPISODE, uri("y")]);
    expect(r.ok && r.v.count).toBe(2);
    expect(p.saved).toEqual([uri("x"), uri("y")]);
    expect(p.playing).toBe(C);
    expect(p.queue).toEqual([]);
    expect(p.seeks).toEqual([{ uri: C, ms: 42_000 }]);
    expect(p.volume).toBe(50);
  });

  it("started while an episode plays: the songs queued after it are saved and playback lands back on the episode", async () => {
    const { p, r } = await walk(EPISODE, [uri("x"), uri("y")]);
    expect(r.ok && r.v.count).toBe(2);
    expect(p.saved).toEqual([uri("x"), uri("y")]);
    expect(p.playing).toBe(EPISODE);
    expect(p.queue).toEqual([]);
    expect(p.seeks).toEqual([{ uri: EPISODE, ms: 42_000 }]);
  });

  it("control: a track-only queue saves the same songs and lands back whatever the query says", async () => {
    const C = uri("cur");
    const { p, r } = await walk(C, [uri("x"), uri("y")]);
    expect(r.ok && r.v.count).toBe(2);
    expect(p.saved).toEqual([uri("x"), uri("y")]);
    expect(p.playing).toBe(C);
    expect(p.queue).toEqual([]);
    expect(p.seeks).toEqual([{ uri: C, ms: 42_000 }]);
  });
  // 71366-1, lane 71381: each test re-imports the module graph (vi.resetModules). Under load average 118 the
  // first test outran the 15 s default, and that timeout is what let its walk write into the next test.
}, 60_000);
