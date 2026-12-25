// Lane 8380, finding 8362-1 (review lane 8362 of a1ac478, lane 8356, finding 8313-2). a1ac478 sent every
// 403 or 404 SpotifyError that reaches saveQueueAction's catch to playbackError, the player-error
// sentence. Its comment and the GOTCHAS line name the walk, but the catch also took the post-walk
// playlist write (service.ts saveQueue: patientResources.createPlaylist, then addItems), which runs after
// the walk has emptied the device's queue. A 404 on that write read "No active device ..." and a 403
// "Spotify wouldn't start playback (...)", although the device played the whole walk. The write's
// errors now take the path they took before a1ac478: fail(e), which since Rem's call 3 (Dec 23, 2026)
// answers messages.ts's vague sentence where it answered Spotify's body.
//
// Real saveQueueAction -> getSpotify -> refreshingToken -> Service -> Resources -> HttpClient over a
// scripted player behind a stubbed fetch (the lane8357 harness). The walk collects 5 songs; then the
// create (or the add) answers 404 or 403. Control: the walk's own first player command answering 403
// PREMIUM_REQUIRED still reads the Premium sentence (a1ac478's case).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SOMETHING_WENT_WRONG } from "@/lib/spotify/messages";
import { copy } from "./copy-text";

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

type Refuse = { on: "create" | "add" | "queue"; status: 403 | 404; body: object };

// A device playing `current` with `queue` after it; the call named by `refuse.on` answers its status
// and body (the client retries a 403 once, which answers the same).
function scriptedPlayer(current: string, queue: string[], refuse: Refuse) {
  const p = { playing: current as string | null, queue: [...queue], volume: 50, created: 0, walked: 0 };
  const refused = () => Response.json(refuse.body, { status: refuse.status });
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    const method = init?.method ?? "GET";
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
      if (refuse.on === "queue") return refused();
      p.queue.push(url.searchParams.get("uri")!);
      return new Response(null, { status: 204 });
    }
    if (method === "POST" && path === "/me/player/next") {
      p.playing = p.queue.shift() ?? null;
      p.walked++;
      return new Response(null, { status: 204 });
    }
    if (method === "PUT" && path.startsWith("/me/player/")) return new Response(null, { status: 204 });
    if (method === "POST" && path === "/me/playlists") {
      if (refuse.on === "create") return refused();
      p.created++;
      return Response.json({ id: `pl${p.created}` }, { status: 201 });
    }
    if (method === "POST" && path.endsWith("/items")) {
      if (refuse.on === "add") return refused();
      return Response.json({ snapshot_id: "s" }, { status: 201 });
    }
    return new Response("unscripted", { status: 500 });
  });
  return p;
}

async function run(refuse: Refuse) {
  const queue = Array.from({ length: 5 }, (_, i) => uri(`q${i}`));
  const p = scriptedPlayer(uri("cur"), queue, refuse);
  const { saveQueueAction } = await import("@/app/(app)/actions");
  const pending = saveQueueAction(process.env.OWNER_UID as string);
  pending.catch(() => {});
  await vi.runAllTimersAsync();
  const out = await pending;
  console.log(`[8380 ${refuse.on} ${refuse.status}] outcome=${JSON.stringify(out)} walkedNexts=${p.walked} queueLeft=${p.queue.length}`);
  return { out, p };
}

describe("8362-1: a refused playlist write after Save queue's walk is not a player error", () => {
  let clock = Date.now();
  beforeEach(() => vi.useFakeTimers({ now: clock + 3_600_000 }));
  afterEach(() => {
    clock = Date.now();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("control: a 403 PREMIUM_REQUIRED on the walk's first player command reads the Premium sentence", async () => {
    const { out } = await run({
      on: "queue",
      status: 403,
      body: { error: { status: 403, message: "Player command failed: Premium required", reason: "PREMIUM_REQUIRED" } },
    });
    expect(out).toEqual({ ok: false, error: copy("ER20") });
  });

  it("a 404 on the playlist create after the walk answers the vague sentence, not No active device", async () => {
    const body = { error: { status: 404, message: "Not found." } };
    const { out, p } = await run({ on: "create", status: 404, body });
    expect(p.walked).toBeGreaterThan(5); // the walk ran: the device was active throughout
    expect(p.queue).toEqual([]);
    expect(out).toEqual({ ok: false, error: SOMETHING_WENT_WRONG });
  });

  it("a 404 on the add after the walk answers the vague sentence, not No active device", async () => {
    const body = { error: { status: 404, message: "Resource not found" } };
    const { out, p } = await run({ on: "add", status: 404, body });
    expect(p.created).toBe(1);
    expect(out).toEqual({ ok: false, error: SOMETHING_WENT_WRONG });
  });

  it("a 403 on the playlist create after the walk answers the vague sentence, not a playback sentence", async () => {
    const body = { error: { status: 403, message: "Insufficient client scope" } };
    const { out } = await run({ on: "create", status: 403, body });
    expect(out).toEqual({ ok: false, error: SOMETHING_WENT_WRONG });
  });
});
