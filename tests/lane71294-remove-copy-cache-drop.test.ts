// Lane 71364, finding 71294-5 (lane 71294's seeded random mutant sample of (app)/actions.ts, mutant M25).
// removeFromPlaylistAction's cache drop after a failed put-back, src/app/(app)/actions.ts:543
// `await store.removeCachedPlaylistTrack(playlistId, uri).catch(() => {});`, was reached by no test: with its
// two arguments swapped it deletes nothing and passed the full npm test. Spotify's DELETE has already taken
// every copy of the uri, so without the drop the revalidated page would still list every cached copy, which
// db.ts's comment on removeCachedPlaylistTrack says the drop prevents ("so it doesn't reappear on the next
// render before the background refresh").
//
// Harness copied from remove-duplicate-copy.test.ts: a scripted one-playlist Spotify that applies DELETE and
// POST to an in-memory list, here with the re-insert POST answering 500; the store is the throwaway SQLite
// file from tests/setup.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Track } from "@/lib/spotify";

vi.mock("next/server", () => ({ after: () => {} }));
vi.mock("next/navigation", () => ({ unstable_rethrow: () => {}, redirect: () => {} }));
vi.mock("@/lib/auth", () => ({}));
// The gate as the owner's session would pass it (multi-user Phase 1).
vi.mock("@/lib/require-user", async () => {
  const { ownerUid } = await import("./owner-store");
  return { requireActionUser: async () => ({ uid: ownerUid(), admin: true }) };
});
vi.mock("@/lib/session", async () => {
  const { spotifyClient } = await import("@/lib/spotify");
  const { ownerUid } = await import("./owner-store");
  return {
    getSpotify: async () => spotifyClient(ownerUid(), { uid: ownerUid(), accessToken: "test-token" }, false, "sim"),
  };
});

const uri = (id: string) => `spotify:track:${id}`;
const track = (id: string, title = id): Track => ({
  id,
  uri: uri(id),
  title,
  artist: "Artist",
  album: "Album",
  albumImage: null,
  durationMs: 1000,
});
const A = track("aaa");
const B = track("bbb");

type Call = { method: string; path: string; body: unknown };

// A one-playlist Spotify: GET returns the header (current snapshot), DELETE removes every occurrence of
// each uri and moves the snapshot, and every POST (the put-back) answers 500 without inserting.
function scriptSpotifyFailingPost(items: string[], snapshot: string) {
  const pl = { items: [...items], snapshot, rev: 0 };
  const calls: Call[] = [];
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method, path: url.pathname, body });
    const ok = (o: unknown) => new Response(JSON.stringify(o), { status: 200 });
    if (method === "GET") {
      return ok({
        id: "p1",
        name: "2017+",
        description: "",
        owner: { id: "me", display_name: "me" },
        tracks: { total: pl.items.length },
        images: [],
        public: false,
        collaborative: false,
        snapshot_id: pl.snapshot,
      });
    }
    if (method === "POST") {
      return new Response(JSON.stringify({ error: { status: 500, message: "Server error" } }), { status: 500 });
    }
    if (method === "DELETE") {
      const gone = new Set((body.items as { uri: string }[]).map((i) => i.uri));
      pl.items = pl.items.filter((u) => !gone.has(u));
    }
    pl.snapshot = `s${++pl.rev}`;
    return ok({ snapshot_id: pl.snapshot });
  });
  return { pl, calls };
}

const db = (await import("./owner-store")).ownerStore();
const actions = await import("@/app/(app)/actions");

describe("71294-5: the put-back fails after Spotify removed every copy", () => {
  beforeEach(async () => {
    await db.storePlaylistTracks("p1", [A, B, A], "s0");
  });
  afterEach(() => vi.unstubAllGlobals());

  it("answers the put-back sentence and drops every cached copy of the uri, leaving [bbb]", async () => {
    const { pl, calls } = scriptSpotifyFailingPost([A.uri, B.uri, A.uri], "s0");
    const r = await actions.removeFromPlaylistAction(process.env.OWNER_UID as string, "p1", A.uri, 0);
    expect(r).toEqual({
      ok: false,
      error: "Spotify removed every copy and putting the other one back failed. Re-add it in Spotify.",
    });
    // The case reached the catch: one DELETE, then the put-back POST at position 1 that failed.
    expect(calls.filter((c) => c.method !== "GET")).toEqual([
      { method: "DELETE", path: "/v1/playlists/p1/items", body: { items: [{ uri: A.uri }] } },
      { method: "POST", path: "/v1/playlists/p1/items", body: { uris: [A.uri], position: 1 } },
    ]);
    expect(pl.items).toEqual([B.uri]);
    expect((await db.getPlaylistTrackOrder("p1")).map((t) => t.uri)).toEqual([B.uri]);
  });
});
