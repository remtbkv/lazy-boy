// Lane 8356, finding 8313-2 (review lane 8313 of 0fa8e96, lane 8308, finding 7898-3). 8308 sent
// Add to queue, Play and Play from playlist's 403/404 through playbackError, so a free account reads
// "Spotify Premium is required for playback.". Save queue is their nearest sibling: its walk is
// player commands (service.ts saveQueue, `addToQueue(SENTINEL_URI)` first), a free account's 403
// PREMIUM_REQUIRED there finds nothing collected and is rethrown, and saveQueueAction's catch was a
// bare `fail(e)`, which answers SpotifyError's message: Spotify's raw JSON body as the toast.
//
// Real saveQueueAction -> getSpotify -> refreshingToken -> Service -> Resources -> HttpClient over a
// scripted player behind a stubbed fetch (the lane8309 harness): GET /me/player answers, every other
// player command answers the scripted error (the client retries a 403 once after 500 ms).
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

const rawTrack = (u: string) => ({
  id: u.split(":")[2],
  uri: u,
  name: u,
  artists: [{ name: "artist" }],
  album: { name: "al", images: [] },
  duration_ms: 200_000,
  type: "track",
});

const PREMIUM = { error: { status: 403, message: "Player command failed: Premium required", reason: "PREMIUM_REQUIRED" } };
const NO_DEVICE = { error: { status: 404, message: "Player command failed: No active device found", reason: "NO_ACTIVE_DEVICE" } };

// `player`: what GET /me/player answers (null = 204, nothing playing). `refuse`: the status and body
// every other /me/player call answers with.
function scriptedPlayer(player: object | null, refuse: { status: number; body: object }) {
  const calls: string[] = [];
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    const path = url.pathname.replace("/v1", "");
    calls.push(`${method} ${path}`);
    if (method === "GET" && path === "/me/player") {
      return player ? Response.json(player) : new Response(null, { status: 204 });
    }
    if (path.startsWith("/me/player")) return Response.json(refuse.body, { status: refuse.status });
    return new Response("unscripted", { status: 500 });
  });
  return calls;
}

const playing = { is_playing: true, progress_ms: 1000, item: rawTrack("spotify:track:cur"), device: { volume_percent: 50 } };

async function saveQueue() {
  const { saveQueueAction } = await import("@/app/(app)/actions");
  const run = saveQueueAction(process.env.OWNER_UID as string);
  await vi.runAllTimersAsync();
  return run;
}

describe("8313-2: Save queue reads Spotify's player error like the play and queue actions", () => {
  let clock = Date.now();
  beforeEach(() => vi.useFakeTimers({ now: clock + 3_600_000 }));
  afterEach(() => {
    clock = Date.now();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("control: nothing playing keeps Save queue's own no-device message", async () => {
    const calls = scriptedPlayer(null, { status: 403, body: PREMIUM });
    const out = await saveQueue();
    console.log(`[8356 idle] outcome=${JSON.stringify(out)} calls=${calls.join(", ")}`);
    expect(out).toEqual({ ok: false, error: "No active device — open Spotify and play a song first." });
  });

  it("a free account's 403 PREMIUM_REQUIRED names Premium, not Spotify's raw JSON", async () => {
    const calls = scriptedPlayer(playing, { status: 403, body: PREMIUM });
    const out = await saveQueue();
    console.log(`[8356 403] outcome=${JSON.stringify(out)} calls=${calls.join(", ")}`);
    expect(calls).toContain("POST /me/player/queue");
    expect(out).toEqual({ ok: false, error: "Spotify Premium is required for playback." });
  });

  it("a 404 NO_ACTIVE_DEVICE on the walk names the device, not Spotify's raw JSON", async () => {
    const calls = scriptedPlayer(playing, { status: 404, body: NO_DEVICE });
    const out = await saveQueue();
    console.log(`[8356 404] outcome=${JSON.stringify(out)} calls=${calls.join(", ")}`);
    expect(out).toEqual({
      ok: false,
      error: "No active device — open Spotify and start playing on the device you want to control.",
    });
  });
});
