// Lane 70246, findings 70159-7 and 70159-8 (audit 70159, hand mutants over (app)/actions.ts, unit U5).
// The transport and play actions send one player command each, and Resume picks the song to start from
// the store's plays. No test held the command an action sends (play vs pause, the playlist context, the
// track offset), playerControl's and Resume's 404 sentence, the bare-403 sentence, Save to Liked's 403
// sentence, the track menu's not-in-library answer, or Resume's choice of song (SESSION_GAP_MS, GAP, a
// lone tap losing to the run, a finished playlist starting over), so a swapped or dropped argument there
// passed every test that imports the file. Ported from the audit's lane70159-player-actions.test.ts and
// the menu case of lane70159-remove-and-menu.test.ts. Controls: addToQueueAction's 404 and Resume with no
// plays, which none of the audit's mutants reach.
//
// Real actions -> getSpotify -> Service -> Resources -> HttpClient over a scripted fetch that records
// each player command; the store is the throwaway SQLite file from tests/setup.ts.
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

type Sent = { method: string; path: string; body: unknown };

// Every call answers 204 and is recorded, unless `answer` returns a Response for it.
function scriptedPlayer(answer?: (method: string, path: string) => Response | undefined) {
  const sent: Sent[] = [];
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    const method = init?.method ?? "GET";
    const path = url.pathname.replace("/v1", "");
    sent.push({ method, path, body: init?.body ? JSON.parse(String(init.body)) : null });
    return answer?.(method, path) ?? new Response(null, { status: 204 });
  });
  return sent;
}

const noDevice = () =>
  Response.json(
    { error: { status: 404, message: "Player command failed: No active device found", reason: "NO_ACTIVE_DEVICE" } },
    { status: 404 },
  );

type Actions = typeof import("@/app/(app)/actions");
const actions = (): Promise<Actions> => import("@/app/(app)/actions");

describe("70159-7: the command each player action sends", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("Play resumes and Pause pauses (playerSetPlayingAction)", async () => {
    const a = await actions();
    const sent = scriptedPlayer();
    expect(await a.playerSetPlayingAction(process.env.OWNER_UID as string, true)).toEqual({ ok: true });
    expect(await a.playerSetPlayingAction(process.env.OWNER_UID as string, false)).toEqual({ ok: true });
    expect(sent.map((s) => `${s.method} ${s.path}`)).toEqual(["PUT /me/player/play", "PUT /me/player/pause"]);
  });

  it.each([
    ["playPlaylistTrackAction", (a: Actions) => a.playPlaylistTrackAction(process.env.OWNER_UID as string, "p70246", "spotify:track:t7")],
    ["playFromPlaylistAction", (a: Actions) => a.playFromPlaylistAction(process.env.OWNER_UID as string, "p70246", "spotify:track:t7")],
  ])("%s starts the playlist AT the clicked track", async (_name, call) => {
    const sent = scriptedPlayer();
    expect(await call(await actions())).toEqual({ ok: true });
    expect(sent).toEqual([
      {
        method: "PUT",
        path: "/me/player/play",
        body: { context_uri: "spotify:playlist:p70246", offset: { uri: "spotify:track:t7" } },
      },
    ]);
  });
});

describe("70159-7: player errors", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("control: addToQueueAction names a missing device on a 404", async () => {
    scriptedPlayer(() => noDevice());
    const out = (await (await actions()).addToQueueAction(process.env.OWNER_UID as string, "spotify:track:t1")) as { ok: boolean; error?: string };
    expect(out.ok).toBe(false);
    expect(out.error).toMatch(/^No active device — /);
  });

  it.each([
    ["playerSetPlayingAction", (a: Actions) => a.playerSetPlayingAction(process.env.OWNER_UID as string, true)],
    ["playPlaylistTrackAction", (a: Actions) => a.playPlaylistTrackAction(process.env.OWNER_UID as string, "p1", "spotify:track:t1")],
  ])("%s names a missing device on a 404, not Spotify's raw body", async (_name, call) => {
    scriptedPlayer(() => noDevice());
    const out = (await call(await actions())) as { ok: boolean; error?: string };
    expect(out.ok).toBe(false);
    expect(out.error).toMatch(/^No active device — /);
  });

  it("a 403 with no reason or message says Premium (the bare-403 branch of playbackError)", async () => {
    scriptedPlayer(() => Response.json({ error: { status: 403 } }, { status: 403 }));
    const out = await (await actions()).playerSetPlayingAction(process.env.OWNER_UID as string, true);
    expect(out).toEqual({
      ok: false,
      error: "Playback control needs Spotify Premium. If this account is Premium, log out and back in to refresh access.",
    });
  });

  it("Save to Liked's 403 asks for a re-login; another failure keeps the generic sentence", async () => {
    const a = await actions();
    scriptedPlayer(() => Response.json({ error: { status: 403, message: "Insufficient client scope" } }, { status: 403 }));
    expect(await a.saveToLikedAction(process.env.OWNER_UID as string, "t1")).toEqual({
      ok: false,
      error: "Couldn't save — log out and back in to allow library changes.",
    });
    vi.unstubAllGlobals();
    scriptedPlayer(() => Response.json({ error: { status: 401, message: "The access token expired" } }, { status: 401 }));
    expect(await a.saveToLikedAction(process.env.OWNER_UID as string, "t1")).toEqual({ ok: false, error: "Couldn't save to Liked Songs." });
  });
});

describe("70159-7: the track menu for a song the store does not hold", () => {
  it("answers the not-in-library sentence", async () => {
    const out = await (await actions()).trackMenuAction(process.env.OWNER_UID as string, "l70246 no such song", "l70246 nobody");
    expect(out).toEqual({ ok: false, error: "This song isn't in the library yet." });
  });
});

// Resume: the playlist's cached order and the store's plays in its context decide the song.
const track = (i: number) => ({
  id: `l70246t${i}`,
  uri: `spotify:track:l70246t${i}`,
  title: `Song ${i}`,
  artist: "Artist",
  album: "Album",
  albumImage: null,
  durationMs: 240_000,
});
const BASE = Date.parse("2026-11-02T15:00:00.000Z");
// One play per position, 4 minutes apart (a 4-minute song each), in the playlist's context. `day` moves
// a case's plays to its own day: plays are unique on (track_id, played_at), so two cases sharing
// timestamps would silently drop each other's plays (the audit's first cut of the GAP case passed on
// GAP = 1 that way).
const playsAt = (pl: string, positions: number[], day: number) =>
  positions.map((pos, k) => ({
    trackId: track(pos).id,
    name: track(pos).title,
    artist: track(pos).artist,
    uri: track(pos).uri,
    album: "Album",
    albumImage: null,
    durationMs: 240_000,
    playedAt: new Date(BASE + day * 86_400_000 + k * 240_000).toISOString(),
    contextType: "playlist",
    contextUri: `spotify:playlist:${pl}`,
  }));

// A fresh playlist id per case: plays accumulate in the shared store file.
async function resumeWith(pl: string, size: number, positions: number[], day: number) {
  const store = ownerStore();
  await store.storePlaylistTracks(pl, Array.from({ length: size }, (_, i) => track(i)));
  if (positions.length) await store.recordPlays(playsAt(pl, positions, day));
  const sent = scriptedPlayer();
  const out = await (await actions()).resumePlaylistAction(process.env.OWNER_UID as string, pl);
  return { out, sent };
}

describe("70159-8: Resume's starting song", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("control: no plays in the playlist start it from the top", async () => {
    const { out, sent } = await resumeWith("l70246none", 5, [], 0);
    expect(out).toMatchObject({ ok: true, fromTop: true, track: "Song 0" });
    expect(sent).toEqual([
      {
        method: "PUT",
        path: "/me/player/play",
        body: { context_uri: "spotify:playlist:l70246none", offset: { uri: track(0).uri } },
      },
    ]);
  });

  it("five in-order plays then one stray tap deep in the list resume after the run, not after the tap", async () => {
    // Holds SESSION_GAP_MS (a 3-minute gap splits every 4-minute play into its own session) and the
    // lone-tap rule (`lastPosRunLen >= 2`).
    const { out, sent } = await resumeWith("l70246tap", 30, [0, 1, 2, 3, 4, 25], 1);
    expect(out).toMatchObject({ ok: true, fromTop: false, track: "Song 5" });
    expect(sent).toEqual([
      {
        method: "PUT",
        path: "/me/player/play",
        body: { context_uri: "spotify:playlist:l70246tap", offset: { uri: track(5).uri } },
      },
    ]);
  });

  it("a skip of two songs inside the run keeps it one run (GAP)", async () => {
    const { out, sent } = await resumeWith("l70246gap", 30, [0, 1, 2, 3, 6], 2);
    expect(out).toMatchObject({ ok: true, fromTop: false, track: "Song 7" });
    expect(sent.length).toBe(1);
  });

  it("a run that reached the last song starts over from the top", async () => {
    const { out, sent } = await resumeWith("l70246end", 5, [2, 3, 4], 3);
    expect(out).toMatchObject({ ok: true, fromTop: true, track: "Song 0" });
    expect(sent.at(-1)).toMatchObject({ body: { offset: { uri: track(0).uri } } });
  });

  it("Resume with no active device names it", async () => {
    const store = ownerStore();
    await store.storePlaylistTracks("l70246nodev", [track(0), track(1)]);
    scriptedPlayer(() => noDevice());
    const out = (await (await actions()).resumePlaylistAction(process.env.OWNER_UID as string, "l70246nodev")) as { ok: boolean; error?: string };
    expect(out.ok).toBe(false);
    expect(out.error).toMatch(/^No active device — /);
  });
});
