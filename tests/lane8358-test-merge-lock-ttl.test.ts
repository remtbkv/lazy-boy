// Lane 8358, finding 8313-5 (review lane 8313 of 080e3fd, lane 8310, finding 7898-2). mergeAction
// holds a store lock so a second click before React disables the button answers "already running"
// instead of creating a second identical playlist (actions.ts withActionLock,
// `store.acquireLock(name, 5 * 60 * 1000)`). lane8310-double-submit.test.ts starts both calls of each
// pair under a frozen fake clock in the same millisecond, so the TTL is never exercised: with
// `acquireLock(name, 0)` the lock is stealable a millisecond later, all six of its cases pass, and a
// second click 50 ms later runs a second merge. This starts the second merge after the first has made
// its first Spotify call and 50 ms more have passed. It pins only that the lock outlives a merge in
// progress, not the 5 min value.
//
// Real mergeAction -> getSpotify -> Service -> Resources -> HttpClient over a scripted Spotify behind a
// stubbed fetch (the lane8310 harness, cut to the calls a merge makes); the store is the throwaway
// SQLite file from tests/setup.ts.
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

const MERGE_BUSY = "A merge of these playlists is already running.";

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

function scriptedSpotify(playlists: Record<string, string[]>) {
  const s = { created: [] as { id: string; uris: string[] }[], calls: 0 };
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    const method = init?.method ?? "GET";
    const path = url.pathname.replace("/v1", "");
    s.calls++;
    await new Promise((r) => setTimeout(r, 20)); // one round trip
    if (method === "POST" && path === "/me/playlists") {
      const id = `new${s.created.length + 1}`;
      s.created.push({ id, uris: [] });
      return Response.json({ id }, { status: 201 });
    }
    const m = path.match(/^\/playlists\/([^/]+)(\/items)?$/);
    if (m && method === "POST" && m[2]) {
      const body = JSON.parse(String(init?.body ?? "{}")) as { uris: string[] };
      s.created.find((c) => c.id === m[1])?.uris.push(...body.uris);
      return Response.json({ snapshot_id: "s" }, { status: 201 });
    }
    if (m && method === "GET" && m[2]) {
      const items = playlists[m[1]] ?? [];
      return Response.json({ items: items.map((u) => ({ added_at: null, item: rawTrack(u) })), total: items.length, next: null });
    }
    if (m && method === "GET") {
      return Response.json({
        id: m[1],
        name: m[1].toUpperCase(),
        description: "",
        owner: { id: "me", display_name: "me" },
        tracks: { total: (playlists[m[1]] ?? []).length },
        images: [],
        public: false,
        collaborative: false,
        snapshot_id: "snap",
      });
    }
    return new Response("unscripted", { status: 500 });
  });
  return s;
}

describe("8313-5: a second merge click a moment after the first", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("answers already running while the first merge is going, and one playlist is made", async () => {
    const { mergeAction } = await import("@/app/(app)/actions");
    const s = scriptedSpotify({ aaa: [uri("a1"), uri("a2")], bbb: [uri("b1")] });
    const first = mergeAction(process.env.OWNER_UID as string, ["aaa", "bbb"]);
    first.catch(() => {});
    for (let i = 0; i < 1000 && s.calls === 0; i++) await vi.advanceTimersByTimeAsync(1);
    expect(s.calls).toBeGreaterThan(0);
    await vi.advanceTimersByTimeAsync(50);
    const second = mergeAction(process.env.OWNER_UID as string, ["aaa", "bbb"]);
    const both = Promise.all([first, second]);
    await vi.runAllTimersAsync();
    const out = await both;
    expect(out[0]).toMatchObject({ ok: true, id: "new1" });
    expect(out[1]).toEqual({ ok: false, error: MERGE_BUSY });
    expect(s.created.length).toBe(1);
  });
});
