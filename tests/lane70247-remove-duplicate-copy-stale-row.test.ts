// Finding 70159-9 (lane 70247, cases from audit lane 70159's U6). removeFromPlaylistAction checks the
// clicked row against the cached order before it touches Spotify when the song is there more than once
// (`if (order[position] !== uri)` → "This playlist changed on Spotify…"), and for a single copy it drops
// the cache row by uri, not by the client's position (`keep.length ? position : undefined`).
// remove-duplicate-copy.test.ts always clicks the row the cache holds, so dropping the check, or passing
// the position for a single copy, passed every test. Known answers:
// - [A,B,A] clicked at row 1 for A → refused with the "changed" sentence, no write, Spotify unchanged
//   (without the check, Spotify deletes both copies and puts both back: reordered, nothing removed);
// - [A,B] clicked at row 0 for B → Spotify [A], cache [A] (with the position passed, the cache keeps B);
// - controls, green on both mutants: [A,B,A] at row 2 → [A,B]; [A,B] at row 1 for B → [A].
// Harness: remove-duplicate-copy.test.ts's (a scripted one-playlist Spotify that applies DELETE/POST,
// getSpotify mocked to a client over it); the store is the throwaway SQLite file from tests/setup.ts.
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Track } from "@/lib/spotify";

vi.mock("next/server", () => ({ after: () => {} }));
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
const A = track("l70247ra");
const B = track("l70247rb");

type Call = { method: string; path: string; body: unknown };

function scriptSpotify(items: string[], snapshot: string) {
  const pl = { items: [...items], snapshot, rev: 0 };
  const calls: Call[] = [];
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method, path: url.pathname, body });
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
const cachedUris = async (id: string) => (await db.getPlaylistTrackOrder(id)).map((t) => t.uri);
const CHANGED = "This playlist changed on Spotify. The list is refreshed; try again.";

describe("70159-9: Remove from playlist with a click the cache does not hold", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("a song held twice, clicked at a row that holds another song, is refused before any write", async () => {
    await db.storePlaylistTracks("l70247p1", [A, B, A], "s0");
    const { pl, calls } = scriptSpotify([A.uri, B.uri, A.uri], "s0");
    const out = await actions.removeFromPlaylistAction(process.env.OWNER_UID as string, "l70247p1", A.uri, 1);
    expect(out).toEqual({ ok: false, error: CHANGED });
    expect(calls.filter((c) => c.method !== "GET")).toEqual([]);
    expect(pl.items).toEqual([A.uri, B.uri, A.uri]);
  });

  it("a single copy clicked at a stale position leaves the cache without the song Spotify removed", async () => {
    await db.storePlaylistTracks("l70247p2", [A, B], "s0");
    const { pl } = scriptSpotify([A.uri, B.uri], "s0");
    const out = await actions.removeFromPlaylistAction(process.env.OWNER_UID as string, "l70247p2", B.uri, 0);
    expect(out).toEqual({ ok: true });
    expect(pl.items).toEqual([A.uri]);
    expect(await cachedUris("l70247p2")).toEqual([A.uri]);
  });
});

describe("70159-9 control: clicks at the row the cache holds", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("the later copy of a song held twice is removed and the other stays in place", async () => {
    await db.storePlaylistTracks("l70247p3", [A, B, A], "s0");
    const { pl } = scriptSpotify([A.uri, B.uri, A.uri], "s0");
    const out = await actions.removeFromPlaylistAction(process.env.OWNER_UID as string, "l70247p3", A.uri, 2);
    expect(out).toEqual({ ok: true });
    expect(pl.items).toEqual([A.uri, B.uri]);
    expect(await cachedUris("l70247p3")).toEqual([A.uri, B.uri]);
  });

  it("a single copy at its own row is removed from Spotify and the cache", async () => {
    await db.storePlaylistTracks("l70247p4", [A, B], "s0");
    const { pl } = scriptSpotify([A.uri, B.uri], "s0");
    const out = await actions.removeFromPlaylistAction(process.env.OWNER_UID as string, "l70247p4", B.uri, 1);
    expect(out).toEqual({ ok: true });
    expect(pl.items).toEqual([A.uri]);
    expect(await cachedUris("l70247p4")).toEqual([A.uri]);
  });
});
