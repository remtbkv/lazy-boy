// Lane 71790, finding 71785-3: the check that the clicked row still holds the song ran only when
// the cache held more than one copy. After a first Remove of one copy of [A, B, A], the cache holds
// one A, so the same request again (the row stays on screen until the action returns; Next runs a
// tab's actions in turn, so a second press runs after the first) or from a second tab still showing
// both copies skipped the check and sent Spotify's DELETE, which takes every copy: Spotify ended at
// [B]. The menu now sends how many copies of the song its list shows, and the action answers
// "changed" when the cache holds a different number. Known answers (scripted Spotify, throwaway store):
// - [A,B,A], remove row 2 twice (both presses see 2 copies): Spotify [A,B], second answer "changed";
// - a second tab's stale [A,B,A] after the first tab's remove: Spotify [A,B], answer "changed";
// - [A,B,C,D], remove B (row 1), then C by its row before the list re-rendered (row 2, which the
//   cache's compaction moved to 1): both removed, Spotify [A,D]. Moving the row check up, as the
//   audit's smallest fix had it, answered "changed" here.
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
const A = track("l71790ra");
const B = track("l71790rb");
const C = track("l71790rc");
const D = track("l71790rd");

// A one-playlist Spotify (tests/remove-duplicate-copy.test.ts's): GET answers the header or one
// page of items, DELETE removes every occurrence of each uri, POST inserts at `position`. Each
// write moves the snapshot. Anything else is unscripted and fails the test.
function scriptSpotify(items: string[], snapshot: string) {
  const pl = { items: [...items], snapshot, rev: 0 };
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.hostname !== "api.spotify.com") throw new Error(`unscripted fetch ${url}`);
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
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
  return pl;
}

const db = (await import("./owner-store")).ownerStore();
const actions = await import("@/app/(app)/actions");
const cachedUris = async (id: string) => (await db.getPlaylistTrackOrder(id)).map((t) => t.uri);
const CHANGED = { ok: false, error: "This playlist changed on Spotify. The list is refreshed; try again." };

describe("71785-3: a second Remove of one copy keeps the copy that was meant to stay", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("the same row pressed twice: Spotify keeps [A,B]", async () => {
    await db.storePlaylistTracks("l71790p1", [A, B, A], "s0");
    const pl = scriptSpotify([A.uri, B.uri, A.uri], "s0");
    expect(await actions.removeFromPlaylistAction(process.env.OWNER_UID as string, "l71790p1", A.uri, 2, 2)).toEqual({ ok: true });
    expect(pl.items).toEqual([A.uri, B.uri]);
    expect(await actions.removeFromPlaylistAction(process.env.OWNER_UID as string, "l71790p1", A.uri, 2, 2)).toEqual(CHANGED);
    expect(pl.items).toEqual([A.uri, B.uri]);
    expect(await cachedUris("l71790p1")).toEqual([A.uri, B.uri]);
  });

  it("a second tab still showing both copies: Spotify keeps [A,B]", async () => {
    // The first tab's remove already ran: Spotify and the cache hold [A,B].
    await db.storePlaylistTracks("l71790p2", [A, B], "s1");
    const pl = scriptSpotify([A.uri, B.uri], "s1");
    expect(await actions.removeFromPlaylistAction(process.env.OWNER_UID as string, "l71790p2", A.uri, 0, 2)).toEqual(CHANGED);
    expect(pl.items).toEqual([A.uri, B.uri]);
  });

  it("two single songs removed in turn, the second by its row before the re-render: both go", async () => {
    await db.storePlaylistTracks("l71790p3", [A, B, C, D], "s0");
    const pl = scriptSpotify([A.uri, B.uri, C.uri, D.uri], "s0");
    expect(await actions.removeFromPlaylistAction(process.env.OWNER_UID as string, "l71790p3", B.uri, 1, 1)).toEqual({ ok: true });
    expect(await actions.removeFromPlaylistAction(process.env.OWNER_UID as string, "l71790p3", C.uri, 2, 1)).toEqual({ ok: true });
    expect(pl.items).toEqual([A.uri, D.uri]);
    expect(await cachedUris("l71790p3")).toEqual([A.uri, D.uri]);
  });
});
