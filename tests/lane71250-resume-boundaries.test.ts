// Lane 71250 (hand mutants over (app)/actions.ts since b036c704). Rules of resumePlaylistAction that
// docs/FEATURES.md "Resume" and the comment above the action state, held by no test before this file:
//   - "a deliberate jump of two or more songs wins": a jump of exactly two songs (mutant 2, `>= 3`);
//   - "(a >3 h gap starts a new session)": a 4 h gap splits (mutant 4, 6 h), an exact 3 h gap does not
//     (mutant 3, `>=`);
//   - "(a gap of up to 10 positions stays one run)": a gap of exactly 10 (mutant 5, `>= GAP`);
//   - "if the run already reached the end, start from the top": a run ending one before the end is not
//     the end (mutant 8, `bestEnd + 2`);
//   - "The song it started, so the bar shows it" (NOW_PLAYING_2S L1): `started` names the song the
//     play command sent (mutant 9, title and artist swapped). home/dock.tsx reads it into the bar.
// Harness as tests/lane70682-resume-gaps.test.ts: real action -> getSpotify -> Service -> Resources
// over a scripted fetch, plays seeded through recordPlays, each case on its own day.
// Landed by lane 71316 for finding 71250-1.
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
  id: `l71250r${i}`,
  uri: `spotify:track:l71250r${i}`,
  title: `Song ${i}`,
  artist: `Artist ${i}`,
  album: "Album",
  albumImage: null,
  durationMs: 200_000 + i,
});
const BASE = Date.parse("2026-11-20T15:00:00.000Z");
const DAY = 86_400_000;
const HOUR = 3_600_000;
const STEP = 240_000;
// One play per [position, msAfterBASE].
const playsAt = (pl: string, list: [number, number][]) =>
  list.map(([pos, at]) => ({
    trackId: track(pos).id,
    name: track(pos).title,
    artist: track(pos).artist,
    uri: track(pos).uri,
    album: "Album",
    albumImage: null,
    durationMs: track(pos).durationMs,
    playedAt: new Date(BASE + at).toISOString(),
    contextType: "playlist",
    contextUri: `spotify:playlist:${pl}`,
  }));
// Positions played 4 minutes apart from `start`.
const seq = (positions: number[], start: number): [number, number][] => positions.map((p, k) => [p, start + k * STEP]);
const range = (a: number, b: number) => Array.from({ length: b - a + 1 }, (_, i) => a + i);

function scriptedPlayer() {
  const sent: unknown[] = [];
  vi.stubGlobal("fetch", async (_input: RequestInfo | URL, init?: RequestInit) => {
    sent.push(init?.body ? JSON.parse(String(init.body)) : null);
    return new Response(null, { status: 204 });
  });
  return sent;
}

async function resumeAt(pl: string, plays: [number, number][], size = 30) {
  const store = ownerStore();
  await store.storePlaylistTracks(pl, range(0, size - 1).map(track));
  await store.recordPlays(playsAt(pl, plays));
  const sent = scriptedPlayer();
  const out = await (await import("@/app/(app)/actions")).resumePlaylistAction(process.env.OWNER_UID as string, pl);
  return { out, sent };
}

describe("71250: Resume's boundaries and the started song", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("a jump of exactly two songs past a longer run wins (FEATURES: two or more songs)", async () => {
    // 0..9 then 20, 21: 20 - 9 = 11 > GAP, two runs; the newest play's run holds two songs.
    const { out, sent } = await resumeAt("l71250jump2", seq([...range(0, 9), 20, 21], 1 * DAY));
    expect(out).toMatchObject({ ok: true, fromTop: false, track: "Song 22" });
    expect(sent).toEqual([{ context_uri: "spotify:playlist:l71250jump2", offset: { uri: track(22).uri } }]);
  });

  it("a 4 h gap starts a new session: today's short restart wins over the deeper run before it", async () => {
    const first = seq(range(0, 19), 2 * DAY);
    const lastAt = first[first.length - 1][1];
    const { out } = await resumeAt("l71250gap4h", [...first, ...seq([0, 1, 2], lastAt + 4 * HOUR)]);
    expect(out).toMatchObject({ ok: true, fromTop: false, track: "Song 3" });
  });

  it("a gap of exactly 3 h is not over 3 h: one session, so a lone tap after it loses to the run", async () => {
    const first = seq(range(0, 9), 3 * DAY);
    const lastAt = first[first.length - 1][1];
    // Split, the session would be the lone 25 and Resume would start Song 26.
    const { out } = await resumeAt("l71250gap3h", [...first, [25, lastAt + 3 * HOUR]]);
    expect(out).toMatchObject({ ok: true, fromTop: false, track: "Song 10" });
  });

  it("a gap of exactly 10 positions stays one run, so the newest play at its end is where you stopped", async () => {
    // 0..5 then 15: 15 - 5 = 10, not over GAP. Broken there, 15 would be a lone tap and Resume would start Song 6.
    const { out } = await resumeAt("l71250gap10", seq([...range(0, 5), 15], 4 * DAY));
    expect(out).toMatchObject({ ok: true, fromTop: false, track: "Song 16" });
  });

  it("a run that stops one song before the end resumes at the last song, not from the top", async () => {
    const { out, sent } = await resumeAt("l71250penult", seq(range(0, 28), 5 * DAY));
    expect(out).toMatchObject({ ok: true, fromTop: false, track: "Song 29" });
    expect(sent).toEqual([{ context_uri: "spotify:playlist:l71250penult", offset: { uri: track(29).uri } }]);
  });

  it("started names the song the play command sent: its id, title, artist and length", async () => {
    const { out, sent } = await resumeAt("l71250started", seq(range(0, 4), 6 * DAY));
    expect(sent).toEqual([{ context_uri: "spotify:playlist:l71250started", offset: { uri: track(5).uri } }]);
    expect(out).toEqual({
      ok: true,
      track: "Song 5",
      fromTop: false,
      started: { id: track(5).id, title: "Song 5", artist: "Artist 5", durationMs: track(5).durationMs },
    });
  });
});
