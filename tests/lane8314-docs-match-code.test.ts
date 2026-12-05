// Lane 8314 (finding 7909-4): the Save-queue doc and the normTrack image comment say what the code does.
// The 7909-4 case from lane 7909's audit: a scripted Spotify behind a stubbed global fetch runs the real
// saveQueue and records its calls; FEATURES.md section 5 must claim the queue read only if saveQueue makes it.
// Nothing reaches Spotify; the store side is tests/setup.ts's throwaway SQLite file.
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const uri = (id: string) => `spotify:track:${id}`;

function rawFor(u: string) {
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

function scriptedSpotify(opts: { current: string; queue: string[] }) {
  const p = { playing: opts.current as string | null, queue: [...opts.queue], volume: 50, calls: [] as string[] };
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    const route = url.pathname.replace(/^\/v1/, "");
    p.calls.push(`${method} ${route}`);
    const ok = () => new Response(null, { status: 204 });
    if (method === "GET" && route === "/me/player") {
      if (!p.playing) return new Response(null, { status: 204 });
      return Response.json({
        is_playing: true,
        progress_ms: 42_000,
        item: rawFor(p.playing),
        device: { volume_percent: p.volume, is_private_session: false },
        context: null,
      });
    }
    if (method === "POST" && route === "/me/player/queue") {
      p.queue.push(url.searchParams.get("uri")!);
      return ok();
    }
    if (method === "POST" && route === "/me/player/next") {
      p.playing = p.queue.shift() ?? null;
      return ok();
    }
    if (method === "PUT" && route === "/me/player/volume") {
      p.volume = Number(url.searchParams.get("volume_percent"));
      return ok();
    }
    if (method === "PUT" && (route === "/me/player/seek" || route === "/me/player/play")) return ok();
    if (method === "POST" && route === "/me/playlists") return Response.json({ id: "pl1" }, { status: 201 });
    if (method === "POST" && route === "/playlists/pl1/items") return Response.json({ snapshot_id: "s" }, { status: 201 });
    return new Response(`unscripted ${method} ${route}`, { status: 500 });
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

const repo = (rel: string) => fs.readFileSync(path.resolve(__dirname, "..", rel), "utf8");

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("7909-4: the docs say what Save queue and normTrack do", () => {
  it("FEATURES.md section 5 claims the queue read only if saveQueue makes it", async () => {
    const doc = repo("docs/FEATURES.md");
    const docSaysRealEndpoint = /we use the real endpoint/.test(doc);
    const p = scriptedSpotify({ current: uri("cur"), queue: [uri("x")] });
    const sp = await freshService();
    const run = sp.saveQueue().catch(() => undefined);
    await vi.runAllTimersAsync();
    await run;
    const readsQueue = p.calls.includes("GET /me/player/queue");
    const nextCalls = p.calls.filter((c) => c === "POST /me/player/next").length;
    console.log(`[8314] docSaysRealEndpoint=${docSaysRealEndpoint} readsQueue=${readsQueue} nextCalls=${nextCalls}`);
    expect(nextCalls).toBeGreaterThan(0);
    expect(docSaysRealEndpoint).toBe(readsQueue);
  });

  it("the comment on currentlyPlaying's image swap names the image normTrack picks", () => {
    const src = repo("src/lib/spotify/resources.ts");
    expect(src).toMatch(/albumImage: images\[1\]\?\.url \?\? images\[0\]\?\.url/);
    expect(src).not.toMatch(/normTrack picks the smallest image/);
  });
});
