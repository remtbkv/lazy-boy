// Lane 70245, finding 70159-6 (audit 70159's hand mutants over (app)/actions.ts, unit U4). Subtract
// reads a never-cached pick live and caches it (playlistTracksCached: "live fetch + cache only when the
// playlist has never been synced"). The library sync caches owned playlists only, so a followed pick is
// that never-cached case. Dropping the cache write (`if (live.length) void store.storePlaylistTracks(id,
// live)...`, mutant M26) passed the full suite while each preview with a followed pick re-read it from
// Spotify. Ported from lane 70159's lane70159-subtract-preview.test.ts, with two more pins it held: the
// overlap tag names the FIRST subtracted playlist holding a song (SubtractTrack.in, M28 and M30), and
// an empty pick list is refused before any read (M27). Control: owned cached picks subtract with no
// Spotify call and one pick, which no mutant above changes.
//
// Real subtractPreviewAction -> getSpotify -> Service -> Resources -> HttpClient over a scripted fetch;
// the store is the throwaway SQLite file from tests/setup.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ownerStore } from "./owner-store";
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
  const t = async () => ({ uid: ownerUid(), accessToken: "t" });
  return {
    signIn: async () => {},
    signOut: async () => {},
    spotifyAccessTokenFor: t,
    readSpotifyAccessToken: t,
    getValidAccessTokenFor: t,
  };
});

const track = (id: string) => ({
  id,
  artist: "Artist",
  title: `Song ${id}`,
  uri: `spotify:track:${id}`,
  album: "Album",
  albumImage: null,
  durationMs: 200_000,
});
const rawTrack = (id: string) => ({
  id,
  uri: `spotify:track:${id}`,
  name: `Song ${id}`,
  artists: [{ name: "Artist" }],
  album: { name: "Album", images: [] },
  duration_ms: 200_000,
  type: "track",
});

// `live`: playlist id -> its track ids, answered on GET /playlists/<id>/items. Every other call is 500,
// so a cached pick that reached Spotify would fail.
function scriptedSpotify(live: Record<string, string[]>) {
  const calls: string[] = [];
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    const method = init?.method ?? "GET";
    const path = url.pathname.replace("/v1", "");
    calls.push(`${method} ${path}`);
    const m = path.match(/^\/playlists\/([^/]+)\/items$/);
    if (m && method === "GET" && live[m[1]]) {
      const items = live[m[1]];
      return Response.json({ items: items.map((id) => ({ added_at: null, item: rawTrack(id) })), total: items.length, next: null });
    }
    return new Response("unscripted", { status: 500 });
  });
  return calls;
}

async function preview(baseId: string, others: { id: string; name: string }[]) {
  const { subtractPreviewAction } = await import("@/app/(app)/actions");
  const run = subtractPreviewAction(process.env.OWNER_UID as string, baseId, others);
  await vi.runAllTimersAsync();
  return run;
}

type Preview = { ok: true; kept: { id: string }[]; overlap: { id: string; in?: string }[] };

describe("70245: Subtract caches a live read, tags overlap first-wins, refuses an empty pick", () => {
  beforeEach(async () => {
    vi.useFakeTimers();
    const owner = ownerStore();
    await owner.storePlaylistTracks("l70245base", [track("l70245a"), track("l70245b"), track("l70245c")]);
    await owner.storePlaylistTracks("l70245x", [track("l70245b")]);
    await owner.storePlaylistTracks("l70245y", [track("l70245b"), track("l70245c")]);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("control: owned cached picks subtract without a Spotify call", async () => {
    const calls = scriptedSpotify({});
    const out = (await preview("l70245base", [{ id: "l70245y", name: "Y" }])) as Preview;
    expect(out.ok).toBe(true);
    expect(out.kept.map((t) => t.id)).toEqual(["l70245a"]);
    expect(out.overlap.map((t) => [t.id, t.in])).toEqual([
      ["l70245b", "Y"],
      ["l70245c", "Y"],
    ]);
    expect(calls).toEqual([]);
  });

  it("a never-cached pick's live read is written to the store", async () => {
    scriptedSpotify({ l70245followed1: ["l70245a", "l70245z"] });
    const out = await preview("l70245base", [{ id: "l70245followed1", name: "Followed" }]);
    expect(out).toMatchObject({ ok: true });
    await vi.waitFor(async () => {
      const cached = await ownerStore().getPlaylistTracks("l70245followed1");
      expect(cached.map((t) => t.id)).toEqual(["l70245a", "l70245z"]);
    });
  });

  it("a never-cached pick is read live once, then served from the cache", async () => {
    const calls = scriptedSpotify({ l70245followed2: ["l70245a", "l70245z"] });
    const first = await preview("l70245base", [{ id: "l70245followed2", name: "Followed" }]);
    expect(first).toMatchObject({ ok: true });
    await vi.runAllTimersAsync();
    const liveReads = calls.length;
    const second = await preview("l70245base", [{ id: "l70245followed2", name: "Followed" }]);
    expect(second).toEqual(first);
    expect(liveReads).toBeGreaterThan(0);
    expect(calls.length - liveReads).toBe(0);
  });

  it("each overlap song names the FIRST subtracted playlist holding it", async () => {
    const calls = scriptedSpotify({});
    const out = (await preview("l70245base", [
      { id: "l70245x", name: "X" },
      { id: "l70245y", name: "Y" },
    ])) as Preview;
    expect(out.ok).toBe(true);
    expect(out.kept.map((t) => t.id)).toEqual(["l70245a"]);
    expect(out.overlap.map((t) => [t.id, t.in])).toEqual([
      ["l70245b", "X"],
      ["l70245c", "Y"],
    ]);
    expect(calls).toEqual([]);
  });

  it("no subtracted playlist is refused before any read", async () => {
    const calls = scriptedSpotify({});
    const out = await preview("l70245base", []);
    expect(out).toEqual({ ok: false, error: copy("CP11") });
    expect(calls).toEqual([]);
  });
});
