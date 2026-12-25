// Lane 70682 (hand mutants over (app)/actions.ts since lane 70159). Five lines of resumePlaylistAction
// survived every test in the repo:
//   - the cache write after a never-cached playlist's live read (lane 70241's catch sits around that
//     read; the write itself, `if (fetched.length > 0) void store.storePlaylistTracks(...)`, is held by
//     nothing, so a followed playlist would be re-read from Spotify on every Resume);
//   - the empty-playlist refusal (`if (tracks.length === 0) throw ...`), without which `tracks[0]` is
//     undefined and the toast is a TypeError;
//   - `bestLen <= 1`: when every run in the session is one lone play, the newest play's run wins;
//   - "first occurrence wins for the rare duplicate" (`if (!posOf.has(tracks[i].id))`);
//   - the name+artist fallback for a relinked track id (`?? posByKey.get(songKey(...))`).
// Harness as tests/lane70252-resume-session-and-newest-run.test.ts: real action -> getSpotify -> Service
// -> Resources over a scripted fetch, plays seeded through recordPlays, each case on its own day so no
// two plays share (track_id, played_at). The store is the throwaway SQLite file from tests/setup.ts.
import { afterEach, describe, expect, it, vi } from "vitest";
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

const track = (i: number) => ({
  id: `l70682r${i}`,
  uri: `spotify:track:l70682r${i}`,
  title: `Song ${i}`,
  artist: "Artist",
  album: "Album",
  albumImage: null,
  durationMs: 240_000,
});
const rawTrack = (i: number) => ({
  id: track(i).id,
  uri: track(i).uri,
  name: track(i).title,
  artists: [{ name: "Artist" }],
  album: { name: "Album", images: [] },
  duration_ms: 240_000,
  type: "track",
});
const BASE = Date.parse("2026-10-20T15:00:00.000Z");
const DAY = 86_400_000;
type T = ReturnType<typeof track>;
// One play per listed track, 4 minutes apart, starting `startMs` after BASE.
const playsOf = (pl: string, list: T[], startMs: number) =>
  list.map((t, k) => ({
    trackId: t.id,
    name: t.title,
    artist: t.artist,
    uri: t.uri,
    album: "Album",
    albumImage: null,
    durationMs: 240_000,
    playedAt: new Date(BASE + startMs + k * 240_000).toISOString(),
    contextType: "playlist",
    contextUri: `spotify:playlist:${pl}`,
  }));
const range = (a: number, b: number) => Array.from({ length: b - a + 1 }, (_, i) => a + i);

// `live`: playlist id -> the positions its GET /items answers. The player answers 204 and records its body.
function scriptedSpotify(live: Record<string, number[]> = {}) {
  const s = { calls: [] as string[], played: [] as unknown[] };
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    const method = init?.method ?? "GET";
    const path = url.pathname.replace("/v1", "");
    s.calls.push(`${method} ${path}`);
    const m = path.match(/^\/playlists\/([^/]+)\/items$/);
    if (m && method === "GET" && live[m[1]]) {
      const items = live[m[1]];
      return Response.json({ items: items.map((i) => ({ added_at: null, item: rawTrack(i) })), total: items.length, next: null });
    }
    if (method === "PUT" && path === "/me/player/play") {
      s.played.push(init?.body ? JSON.parse(String(init.body)) : null);
      return new Response(null, { status: 204 });
    }
    return new Response("unscripted", { status: 500 });
  });
  return s;
}

async function resume(pl: string) {
  return (await import("@/app/(app)/actions")).resumePlaylistAction(process.env.OWNER_UID as string, pl);
}

describe("70682: Resume past lanes 70241, 70246 and 70252", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("a never-cached playlist is read live once, then the next Resume reads the cache", async () => {
    const pl = "l70682cold";
    const s = scriptedSpotify({ [pl]: [0, 1, 2] });
    expect(await resume(pl)).toMatchObject({ ok: true, fromTop: true, track: "Song 0" });
    await vi.waitFor(async () => expect(await ownerStore().getPlaylistTrackOrder(pl)).toHaveLength(3));
    s.calls.length = 0;
    expect(await resume(pl)).toMatchObject({ ok: true, fromTop: true, track: "Song 0" });
    expect(s.calls).toEqual(["PUT /me/player/play"]);
  });

  it("an empty playlist answers the no-playable-tracks sentence and sends no play", async () => {
    const pl = "l70682empty";
    const s = scriptedSpotify({ [pl]: [] });
    expect(await resume(pl)).toEqual({ ok: false, error: copy("ER25") });
    expect(s.played).toEqual([]);
  });

  it("two lone plays far apart in one session: the newest one's run wins (bestLen <= 1)", async () => {
    const pl = "l70682lone";
    await ownerStore().storePlaylistTracks(pl, range(0, 29).map(track));
    // 5 then 20: 20 - 5 = 15 > GAP, two runs of one play each; the newest play is 20.
    await ownerStore().recordPlays(playsOf(pl, [track(5), track(20)], 2 * DAY));
    const s = scriptedSpotify();
    expect(await resume(pl)).toMatchObject({ ok: true, fromTop: false, track: "Song 21" });
    expect(s.played).toEqual([{ context_uri: `spotify:playlist:${pl}`, offset: { uri: track(21).uri } }]);
  });

  it("a song the playlist holds twice maps to its first position", async () => {
    const pl = "l70682dup";
    const list = range(0, 14).map(track);
    list[12] = track(4); // the same song again, at position 12
    await ownerStore().storePlaylistTracks(pl, list);
    await ownerStore().recordPlays(playsOf(pl, range(0, 4).map(track), 4 * DAY));
    const s = scriptedSpotify();
    // Played 0..4 in order: resume at position 5, not after the second copy at 12.
    expect(await resume(pl)).toMatchObject({ ok: true, fromTop: false, track: "Song 5" });
    expect(s.played).toEqual([{ context_uri: `spotify:playlist:${pl}`, offset: { uri: track(5).uri } }]);
  });

  it("a play under a relinked track id still counts, matched by name and artist", async () => {
    const pl = "l70682relink";
    await ownerStore().storePlaylistTracks(pl, range(0, 9).map(track));
    // Songs 0..2 under the playlist's ids, then Song 3 under another id (track relinking).
    const relinked = { ...track(3), id: "l70682relinked3", uri: "spotify:track:l70682relinked3" };
    await ownerStore().recordPlays(playsOf(pl, [track(0), track(1), track(2), relinked], 6 * DAY));
    const s = scriptedSpotify();
    expect(await resume(pl)).toMatchObject({ ok: true, fromTop: false, track: "Song 4" });
    expect(s.played).toEqual([{ context_uri: `spotify:playlist:${pl}`, offset: { uri: track(4).uri } }]);
  });
});
