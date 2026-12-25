// Lane 71805, audit 71804 F3 (its probe, kept, with an 11 s limit in place of 30 s).
// removeFromPlaylistAction on a song held twice
// (src/app/(app)/actions.ts:533-543): Spotify's DELETE takes every copy, then the other copy is put
// back with a POST on the FAST client (getSpotify, session.ts:21). If that POST meets a rate limit
// with Retry-After over 10 s, the fast client gives up after one 5.25 s sleep (client.ts:181-183),
// and the action answers "Spotify removed every copy and putting the other one back failed": the
// copy the user meant to keep is gone. Save queue's write after its walk is the same shape and
// already runs on the patient client for this reason (service.ts:313-319, finding 7898-1).
// Harness: tests/lane70247-remove-duplicate-copy-stale-row.test.ts's scripted one-playlist Spotify,
// whose first POST answers 429 with Retry-After: 11 and whose later POSTs apply. The fast client
// sleeps its 5 s cap, finds 6 s left and gives up; the patient one waits the 11 s and sends. Real
// timers: about 5.5 s before the fix, about 11.5 s after.
import { afterEach, describe, expect, it, vi } from "vitest";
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
const A = track("l71804ra");
const B = track("l71804rb");

function scriptSpotify(items: string[], snapshot: string) {
  const pl = { items: [...items], snapshot, rev: 0 };
  const calls: { method: string; status: number }[] = [];
  let posts = 0;
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    const ok = (o: unknown) => {
      calls.push({ method, status: 200 });
      return new Response(JSON.stringify(o), { status: 200 });
    };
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
        id: "p",
        name: "P",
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
      if (posts++ === 0) {
        // The app-wide limit, tripped by anyone's calls: one throttled answer, then Spotify is fine.
        calls.push({ method, status: 429 });
        return new Response('{"error":{"status":429,"message":"API rate limit exceeded"}}', {
          status: 429,
          headers: { "Retry-After": "11" },
        });
      }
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

afterEach(() => vi.unstubAllGlobals());

describe("lane 71805 (71804 F3): removing one copy of a song held twice, under an 11 s rate limit", () => {
  it("the other copy is still in the playlist afterwards", async () => {
    const id = "l71805-putback";
    await db.storePlaylistTracks(id, [A, B, A], "s0");
    const sp = scriptSpotify([A.uri, B.uri, A.uri], "s0");
    const started = Date.now();
    const r = await actions.removeFromPlaylistAction(process.env.OWNER_UID as string, id, A.uri, 2);
    // Setup holds today: the DELETE went out and took both copies before the put-back was tried.
    expect(sp.calls.some((c) => c.method === "DELETE")).toBe(true);
    // [A, B]: the put-back waited the limit out. Before, Spotify held [B] and the action said the
    // put-back failed.
    expect(sp.pl.items).toEqual([A.uri, B.uri]);
    expect(r).toEqual({ ok: true });
    expect(Date.now() - started).toBeGreaterThanOrEqual(10_000);
  }, 60_000);
});
