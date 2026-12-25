// Lane 70682 (hand mutants over (app)/actions.ts since lane 70159). removeFromPlaylistAction's "changed"
// refusal re-stores the live list WITH Spotify's snapshot (`store.storePlaylistTracks(playlistId, tracks,
// live.snapshot)`). Dropping the snapshot argument passed every test: remove-duplicate-copy's "edited on
// Spotify" case checks the refreshed tracks, not the snapshot. Without it the cache keeps the old
// snapshot, so the user's retry re-reads every track of the playlist from Spotify again (`!cachedSnap ||
// live.snapshot !== cachedSnap`) and the refreshed page's PlaylistTracksSync re-pages it once more.
// Harness as tests/remove-duplicate-copy.test.ts (scripted one-playlist Spotify that applies DELETE and
// POST to an in-memory list; the store is the throwaway SQLite file from tests/setup.ts).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Track } from "@/lib/spotify";

vi.mock("next/server", () => ({ after: () => {} }));
vi.mock("next/cache", () => ({ revalidatePath: () => {} }));
vi.mock("next/navigation", () => ({ unstable_rethrow: () => {}, redirect: () => {} }));
vi.mock("@/lib/auth", () => ({}));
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
const track = (id: string): Track => ({
  id,
  uri: uri(id),
  title: id,
  artist: "Artist",
  album: "Album",
  albumImage: null,
  durationMs: 1000,
});
const A = track("l70682aa");
const B = track("l70682bb");
const PL = "l70682pl";

function scriptSpotify(items: string[], snapshot: string) {
  const pl = { items: [...items], snapshot, rev: 0 };
  const calls: { method: string; path: string }[] = [];
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method, path: url.pathname });
    const ok = (o: unknown) => new Response(JSON.stringify(o), { status: 200 });
    if (method === "GET" && url.pathname.endsWith("/items")) {
      return ok({
        items: pl.items.map((u) => {
          const id = u.split(":")[2];
          return {
            added_at: null,
            item: { id, uri: u, name: id, artists: [{ name: "Artist" }], album: { name: "Album", images: [] }, duration_ms: 1000 },
          };
        }),
        total: pl.items.length,
        next: null,
      });
    }
    if (method === "GET") {
      return ok({
        id: PL,
        name: "l70682",
        description: "",
        owner: { id: "me", display_name: "me" },
        tracks: { total: pl.items.length },
        images: [],
        public: false,
        collaborative: false,
        snapshot_id: pl.snapshot,
      });
    }
    if (method === "DELETE") {
      const gone = new Set((body.items as { uri: string }[]).map((i) => i.uri));
      pl.items = pl.items.filter((u) => !gone.has(u));
    } else if (method === "POST") {
      const at = body.position ?? pl.items.length;
      pl.items.splice(at, 0, ...(body.uris as string[]));
    }
    pl.snapshot = `s${++pl.rev}`;
    return ok({ snapshot_id: pl.snapshot });
  });
  return { pl, calls };
}

const db = (await import("./owner-store")).ownerStore();
const actions = await import("@/app/(app)/actions");

describe("70682: the changed refusal stores Spotify's snapshot with the refreshed list", () => {
  beforeEach(async () => {
    await db.storePlaylistTracks(PL, [A, B, A], "s0");
  });
  afterEach(() => vi.unstubAllGlobals());

  it("after the refusal the cache holds the live snapshot, and the retry reads no tracks again", async () => {
    // Reordered on Spotify since the cache was read: [A,A,B] against the cache's [A,B,A], snapshot s7.
    // Same count, so the local-files refusal does not take it; the live list differs, so "changed" does.
    const s = scriptSpotify([A.uri, A.uri, B.uri], "s7");
    const first = await actions.removeFromPlaylistAction(process.env.OWNER_UID as string, PL, A.uri, 2);
    expect(first).toEqual({ ok: false, error: "This playlist changed on Spotify. The list is refreshed; try again." });
    expect(await db.getPlaylistSnapshot(PL)).toBe("s7");
    expect((await db.getPlaylistTrackOrder(PL)).map((t) => t.uri)).toEqual([A.uri, A.uri, B.uri]);

    // The retry on the refreshed list (row 1 is the second A) reads the header only, then writes.
    s.calls.length = 0;
    const second = await actions.removeFromPlaylistAction(process.env.OWNER_UID as string, PL, A.uri, 1);
    expect(second).toEqual({ ok: true });
    expect(s.calls.filter((c) => c.method === "GET" && c.path.endsWith("/items"))).toEqual([]);
    expect(s.pl.items).toEqual([A.uri, B.uri]);
  });
});
