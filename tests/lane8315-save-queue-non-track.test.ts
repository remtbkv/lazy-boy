// Lane 8315 (finding 7909-1): Save queue's walk read its position through currentlyPlaying(),
// which answers null for a podcast episode or a local file, so the walk ended there: only the
// songs before it were saved, the episode was seeked to the old song's position, and the rest of
// the queue, the sentinel and the old song stayed queued. The walk now follows the player item's
// uri and steps over non-track items without saving them.
//
// Real spotifyClient -> Service -> Resources -> HttpClient against a scripted Spotify behind a
// stubbed global fetch (lane 7909's harness); the store side is tests/setup.ts's throwaway SQLite
// file. Nothing reaches Spotify.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const SENTINEL = "spotify:track:6sVK7RXMHRGxAefiqEGEbP";
const uri = (id: string) => `spotify:track:${id}`;
const EPISODE = "spotify:episode:5ep0dE";
const EPISODE2 = "spotify:episode:7ep1dF";
const LOCAL = "spotify:local:Some+Artist:Some+Album:Home+Demo:200";

type Raw = Record<string, unknown>;

function rawFor(u: string): Raw {
  if (u.startsWith("spotify:episode:")) {
    return { id: u.split(":")[2], uri: u, name: "Episode 12", type: "episode", duration_ms: 3_000_000 };
  }
  if (u.startsWith("spotify:local:")) {
    return { id: null, uri: u, name: "Home Demo", type: "track", is_local: true, artists: [{ name: "Some Artist" }], duration_ms: 200_000 };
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

function scriptedSpotify(opts: { current: string; queue: string[]; context?: string[] }) {
  const p = {
    playing: opts.current as string | null,
    isPlaying: true,
    queue: [...opts.queue],
    context: [...(opts.context ?? [])],
    volume: 50,
    seeks: [] as { uri: string | null; ms: number }[],
    created: 0,
    saved: [] as string[],
  };
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    const path = url.pathname.replace(/^\/v1/, "");
    const ok = () => new Response(null, { status: 204 });
    if (method === "GET" && path === "/me/player") {
      if (!p.playing) return new Response(null, { status: 204 });
      return Response.json({
        is_playing: p.isPlaying,
        progress_ms: 42_000,
        item: rawFor(p.playing),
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
      p.isPlaying = true;
      return ok();
    }
    if (method === "PUT" && path === "/me/player/play") {
      p.isPlaying = true;
      return ok();
    }
    if (method === "PUT" && path === "/me/player/seek") {
      p.seeks.push({ uri: p.playing, ms: Number(url.searchParams.get("position_ms")) });
      return ok();
    }
    if (method === "PUT" && path === "/me/player/volume") {
      p.volume = Number(url.searchParams.get("volume_percent"));
      return ok();
    }
    if (method === "POST" && path === "/me/playlists") {
      p.created += 1;
      return Response.json({ id: "pl1" }, { status: 201 });
    }
    if (method === "POST" && path === "/playlists/pl1/items") {
      const body = JSON.parse(String(init?.body)) as { uris: string[] };
      p.saved.push(...body.uris);
      return Response.json({ snapshot_id: "s" }, { status: 201 });
    }
    return new Response(`unscripted ${method} ${path}`, { status: 500 });
  });
  return p;
}

async function freshService() {
  vi.resetModules();
  const mod = await import("@/lib/spotify");
  const { ownerUid } = await import("./owner-store");
  const owner = ownerUid();
  return mod.spotifyClient(owner, { uid: owner, accessToken: "test-token" }, false, "sim");
}

async function settle<T>(pr: Promise<T>): Promise<{ ok: true; v: T } | { ok: false; e: unknown }> {
  const out = pr.then((v) => ({ ok: true as const, v }), (e) => ({ ok: false as const, e }));
  await vi.runAllTimersAsync();
  return out;
}

const state = (p: ReturnType<typeof scriptedSpotify>) =>
  `saved=${JSON.stringify(p.saved)} playing=${p.playing} queue=${JSON.stringify(p.queue)} seeks=${JSON.stringify(p.seeks)} volume=${p.volume}`;

// Every case: the walk ends on the re-queued current song, the sentinel and that song are consumed,
// the context is untouched, the seek lands on the current song, the volume comes back.
async function walk(queue: string[]) {
  const C = uri("cur");
  const p = scriptedSpotify({ current: C, queue, context: [uri("z1")] });
  const sp = await freshService();
  const r = await settle(sp.saveQueue());
  console.log(`[8315] queue=${JSON.stringify(queue)} outcome=${JSON.stringify(r.ok ? r.v : String((r as { e: unknown }).e))} ${state(p)}`);
  return { C, p, r };
}

function landedBack(C: string, p: ReturnType<typeof scriptedSpotify>) {
  expect(p.playing).toBe(C);
  expect(p.queue).toEqual([]);
  expect(p.context).toEqual([uri("z1")]);
  expect(p.seeks).toEqual([{ uri: C, ms: 42_000 }]);
  expect(p.volume).toBe(50);
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("7909-1: Save queue walks past a podcast episode or local file", () => {
  for (const [label, odd] of [
    ["episode", EPISODE],
    ["local file", LOCAL],
  ] as const) {
    it(`a queued ${label} mid-queue: the songs after it are saved, it is not, and playback lands back on the current song`, async () => {
      const { C, p, r } = await walk([uri("x"), odd, uri("y")]);
      expect(r.ok && r.v.count).toBe(2);
      expect(p.saved).toEqual([uri("x"), uri("y")]);
      expect(p.created).toBe(1);
      landedBack(C, p);
    });
  }

  it("two episodes in a row: both are stepped over and the songs either side are saved", async () => {
    const { C, p, r } = await walk([uri("x"), EPISODE, EPISODE2, uri("y")]);
    expect(r.ok && r.v.count).toBe(2);
    expect(p.saved).toEqual([uri("x"), uri("y")]);
    landedBack(C, p);
  });

  it("control: a queue of only tracks saves the same URIs in the same order as before the fix", async () => {
    const queue = [uri("a"), SENTINEL, uri("b"), uri("c")];
    const { C, p, r } = await walk(queue);
    expect(r.ok && r.v.count).toBe(4);
    expect(p.saved).toEqual(queue);
    landedBack(C, p);
  });
});
