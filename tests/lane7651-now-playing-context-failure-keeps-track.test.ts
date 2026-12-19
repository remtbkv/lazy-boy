// Lane 7651 (7613 Tier 3 note, now-playing/route.ts:68-72): the player read succeeded, so a
// transient failure resolving a never-cached context name must not turn the answer into a 503
// (or a 429). The chip held its last state for as long as that context kept failing. The
// answer is the track with no context name; the failure is not cached as the name (the next
// poll retries it), and a 429 from the lookup still leaves the client's shared cooldown set.
// Real route, real Spotify client, real store (the throwaway SQLite file); fetch is scripted.
import { afterEach, describe, expect, it, vi } from "vitest";

const OWNER = vi.hoisted(() => "ownerownerow");
vi.mock("@/lib/auth", () => ({
  auth: async () => ({ user: {}, uid: OWNER, admin: true }),
  spotifyAccessTokenFor: async () => ({ uid: OWNER, accessToken: "test-token" }),
}));

const URI = "spotify:playlist:p7651";
const PLAYER = {
  is_playing: true,
  progress_ms: 23_000,
  timestamp: 1_761_028_807_550,
  item: {
    type: "track",
    id: "t1",
    name: "Faint",
    uri: "spotify:track:t1",
    duration_ms: 162_106,
    artists: [{ name: "Linkin Park" }],
    album: { name: "Meteora", images: [{ url: "big" }] },
  },
  device: { is_private_session: false },
  context: { type: "playlist", uri: URI },
};

// /me/player answers 200 with PLAYER; the context lookup answers `context`.
function scriptFetch(context: { status: number; headers?: Record<string, string> }) {
  const paths: string[] = [];
  vi.stubGlobal("fetch", async (url: RequestInfo | URL) => {
    const p = new URL(String(url)).pathname;
    paths.push(p);
    if (p === "/v1/me/player") return new Response(JSON.stringify(PLAYER), { status: 200 });
    return new Response("upstream", { status: context.status, headers: context.headers });
  });
  return paths;
}

async function load() {
  vi.resetModules();
  const { GET } = await import("@/app/api/now-playing/route");
  const { spotifyCooldownMs } = await import("@/lib/spotify");
  const { ownerStore } = await import("./owner-store");
  return { GET, spotifyCooldownMs, store: ownerStore() };
}

describe("/api/now-playing: a failed context-name lookup keeps the track", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("context lookup 500: 200 with the track and a null context, nothing cached", async () => {
    const paths = scriptFetch({ status: 500 });
    const { GET, store } = await load();
    const res = await GET();
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.playing.track.id).toBe("t1");
    expect(body.playing.context).toBeNull();
    expect(paths).toContain("/v1/playlists/p7651");
    // Not negative-cached: a transient failure stays unresolved for the next poll.
    expect(await store.getContextName(URI)).toBeUndefined();
  });

  // Lane 7679 (review of 7651): the other transient failures the comment names take the same
  // path, and a 404 is still the one failure the route negative-caches. Each case plays its own
  // context URI: the file shares one store, and a cached row would read as the next case's answer.
  async function trackNoContext(uri: string, context: () => Promise<Response>) {
    const player = { ...PLAYER, context: { type: "playlist", uri } };
    vi.stubGlobal("fetch", async (url: RequestInfo | URL) =>
      new URL(String(url)).pathname === "/v1/me/player"
        ? new Response(JSON.stringify(player), { status: 200 })
        : context(),
    );
    const { GET, store } = await load();
    const res = await GET();
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.playing.track.id).toBe("t1");
    expect(body.playing.context).toBeNull();
    return store;
  }

  it("context lookup answers 200 with a non-JSON body: the track, nothing cached", async () => {
    const uri = "spotify:playlist:p7679html";
    const store = await trackNoContext(uri, async () => new Response("<html>edge error</html>", { status: 200 }));
    expect(await store.getContextName(uri)).toBeUndefined();
  });

  // 70789-2 (lane 70830): fake setTimeout carries the client's three transient retries
  // (500 + 1000 + 1500 ms, client.ts:157-158) without waiting them out.
  it("context lookup times out on every attempt: the track, nothing cached", async () => {
    const uri = "spotify:playlist:p7679timeout";
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    const pending = trackNoContext(uri, async () => {
      throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
    });
    pending.catch(() => {});
    await vi.advanceTimersByTimeAsync(3_000);
    const store = await pending;
    expect(await store.getContextName(uri)).toBeUndefined();
  }, 15_000);

  it("context lookup 404: the track, and the context negative-cached as before", async () => {
    const uri = "spotify:playlist:p7679gone";
    const store = await trackNoContext(uri, async () => new Response("gone", { status: 404 }));
    expect(await store.getContextName(uri)).toBeNull();
  });

  // Last: the 429 leaves this module instance's cooldown set (resetModules isolates the rest).
  it("context lookup 429: 200 with the track and a null context, the cooldown still set", async () => {
    scriptFetch({ status: 429, headers: { "Retry-After": "600" } });
    const { GET, spotifyCooldownMs, store } = await load();
    const res = await GET();
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.playing.track.id).toBe("t1");
    expect(body.playing.context).toBeNull();
    expect(await store.getContextName(URI)).toBeUndefined();
    // The cooldown is untouched by the route: ~600 s, as Spotify asked. Production makes a Retry-After
    // past 120 s a long ban on the lookup's bucket (library), persisted as app_meta cooldown:library,
    // where main set the shared window spotifyCooldownMs() reads (lane 71710).
    const { getAppMeta } = await import("@/lib/app-db");
    expect(Number(await getAppMeta("cooldown:library")) - Date.now()).toBeGreaterThan(590_000);
    expect(spotifyCooldownMs()).toBe(0); // the player bucket and the shared window stay open
  });
});
