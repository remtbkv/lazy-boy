// Lane 70252 (review of lanes 70241-70251). Two rules of resumePlaylistAction's song choice that lane
// 70246's cases do not reach, since each of its cases is one session with one run:
//   - session scope: an older, deeper session is dropped when a newer session starts (the "recency"
//     protection in the comment above resumePlaylistAction);
//   - the run holding the newest play wins over a longer earlier run (audit 2026-08-19 wave 2, C1).
// Green at main; red on review mutants P1 (`sessionStart = i` never set), P2 (lastPos read from
// the session's first play) and P3 (the newest-run line dropped). The control (a lone stray tap
// after a long run) stays green on all three. Harness as
// tests/lane70246-player-actions-and-resume.test.ts. Landed by lane 70333 (finding 70252-1).
import { afterEach, describe, expect, it, vi } from "vitest";
import { ownerStore } from "./owner-store";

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
  id: `l70252t${i}`,
  uri: `spotify:track:l70252t${i}`,
  title: `Song ${i}`,
  artist: "Artist",
  album: "Album",
  albumImage: null,
  durationMs: 240_000,
});
const BASE = Date.parse("2026-11-12T15:00:00.000Z");
// One play per listed position, 4 minutes apart, starting `startMs` after BASE.
const plays = (pl: string, positions: number[], startMs: number) =>
  positions.map((pos, k) => ({
    trackId: track(pos).id,
    name: track(pos).title,
    artist: track(pos).artist,
    uri: track(pos).uri,
    album: "Album",
    albumImage: null,
    durationMs: 240_000,
    playedAt: new Date(BASE + startMs + k * 240_000).toISOString(),
    contextType: "playlist",
    contextUri: `spotify:playlist:${pl}`,
  }));

function scriptedPlayer() {
  const sent: unknown[] = [];
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    sent.push(init?.body ? JSON.parse(String(init.body)) : null);
    return new Response(null, { status: 204 });
  });
  return sent;
}

const range = (a: number, b: number) => Array.from({ length: b - a + 1 }, (_, i) => a + i);

describe("70252: Resume's session scope and newest run", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("a deep session days ago loses to today's short restart: resume after today's third song", async () => {
    const pl = "l70252sess";
    const store = ownerStore();
    await store.storePlaylistTracks(pl, range(0, 29).map(track));
    await store.recordPlays([...plays(pl, range(0, 19), 0), ...plays(pl, [0, 1, 2], 2 * 86_400_000)]);
    const sent = scriptedPlayer();
    const out = await (await import("@/app/(app)/actions")).resumePlaylistAction(process.env.OWNER_UID as string, pl);
    expect(out).toMatchObject({ ok: true, fromTop: false, track: "Song 3" });
    expect(sent).toEqual([{ context_uri: `spotify:playlist:${pl}`, offset: { uri: track(3).uri } }]);
  });

  it("in one session, a jump of three plays past a longer run resumes after the jump", async () => {
    const pl = "l70252jump";
    const store = ownerStore();
    await store.storePlaylistTracks(pl, range(0, 29).map(track));
    // 0..9 then 20..22: 20 - 9 = 11 > GAP, so two runs; the newest play (22) is in the second.
    await store.recordPlays(plays(pl, [...range(0, 9), 20, 21, 22], 5 * 86_400_000));
    const sent = scriptedPlayer();
    const out = await (await import("@/app/(app)/actions")).resumePlaylistAction(process.env.OWNER_UID as string, pl);
    expect(out).toMatchObject({ ok: true, fromTop: false, track: "Song 23" });
    expect(sent).toEqual([{ context_uri: `spotify:playlist:${pl}`, offset: { uri: track(23).uri } }]);
  });

  it("control: a lone stray tap after a long run in one session resumes after the long run", async () => {
    const pl = "l70252ctrl";
    const store = ownerStore();
    await store.storePlaylistTracks(pl, range(0, 29).map(track));
    // 0..9 then 25 alone: 25 - 9 = 16 > GAP, so two runs; the newest play's run has length 1.
    await store.recordPlays(plays(pl, [...range(0, 9), 25], 8 * 86_400_000));
    const sent = scriptedPlayer();
    const out = await (await import("@/app/(app)/actions")).resumePlaylistAction(process.env.OWNER_UID as string, pl);
    expect(out).toMatchObject({ ok: true, fromTop: false, track: "Song 10" });
    expect(sent).toEqual([{ context_uri: `spotify:playlist:${pl}`, offset: { uri: track(10).uri } }]);
  });
});
