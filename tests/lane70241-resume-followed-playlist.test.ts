// Lane 70241, finding 70159-1 (the 403 half), ported from lane 70159's
// lane70159-resume-followed-playlist.test.ts. Resume reads a never-cached playlist live
// (resumePlaylistAction in (app)/actions.ts), and the library sync caches owned playlists only, so a
// followed playlist the dock lists is always read live. In development mode Spotify answers that read
// 403 for another account's playlist (GOTCHAS). Merge (8362-2) and Subtract (8388-1) answer that 403
// with FORBIDDEN_PLAYLIST; before this lane Resume's catch sent it to playbackError, whose bare-
// "Forbidden" branch said "Playback control needs Spotify Premium. If this account is Premium, log out
// and back in to refresh access."
//
// The audit's 404 case (a deleted playlist's read is told "No active device") is left out: which
// sentence it gets is the same choice as 8472-3, which is Rem's.
//
// Controls: an owned cached playlist resumes with one player command, and a 404 or a 403 from the
// player itself still gets playbackError's sentence.
//
// Real resumePlaylistAction -> getSpotify -> Service -> Resources -> HttpClient over a scripted fetch;
// the store is the throwaway SQLite file from tests/setup.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FORBIDDEN_PLAYLIST } from "@/lib/spotify/messages";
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

const track = (id: string) => ({
  id,
  artist: "Artist",
  title: `Song ${id}`,
  uri: `spotify:track:${id}`,
  album: "Album",
  albumImage: null,
  durationMs: 200_000,
});

// `items`: playlist id -> the status its GET /items answers. The player answers `player` (204 default).
function scriptedSpotify(items: Record<string, 403>, player: 204 | 403 | 404 = 204) {
  const calls: string[] = [];
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    const method = init?.method ?? "GET";
    const path = url.pathname.replace("/v1", "");
    calls.push(`${method} ${path}`);
    const m = path.match(/^\/playlists\/([^/]+)\/items$/);
    if (m && method === "GET" && items[m[1]] === 403) {
      return Response.json({ error: { status: 403, message: "Forbidden" } }, { status: 403 });
    }
    if (method === "PUT" && path === "/me/player/play") {
      if (player === 404) {
        return Response.json(
          { error: { status: 404, message: "Player command failed: No active device found", reason: "NO_ACTIVE_DEVICE" } },
          { status: 404 },
        );
      }
      if (player === 403) {
        return Response.json({ error: { status: 403, message: "Forbidden" } }, { status: 403 });
      }
      return new Response(null, { status: 204 });
    }
    return new Response("unscripted", { status: 500 });
  });
  return calls;
}

async function resume(id: string) {
  const { resumePlaylistAction } = await import("@/app/(app)/actions");
  const run = resumePlaylistAction(process.env.OWNER_UID as string, id);
  await vi.runAllTimersAsync();
  return run;
}

describe("70159-1: Resume on a followed playlist this app may not read", () => {
  beforeEach(async () => {
    vi.useFakeTimers();
    await ownerStore().storePlaylistTracks("l70241own", [track("l70241a"), track("l70241b")]);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("control: an owned cached playlist resumes from the top with one player command", async () => {
    const calls = scriptedSpotify({});
    const out = await resume("l70241own");
    expect(out).toMatchObject({ ok: true, fromTop: true, track: "Song l70241a" });
    expect(calls).toEqual(["PUT /me/player/play"]);
  });

  it("control: a 404 from the player still names the missing device", async () => {
    scriptedSpotify({}, 404);
    const out = (await resume("l70241own")) as { ok: boolean; error?: string };
    expect(out.ok).toBe(false);
    expect(out.error).toMatch(/^No active device — /);
  });

  it("control: a bare 403 from the player still gets the Premium sentence", async () => {
    scriptedSpotify({}, 403);
    const out = (await resume("l70241own")) as { ok: boolean; error?: string };
    expect(out).toEqual({
      ok: false,
      error: "Playback control needs Spotify Premium. If this account is Premium, log out and back in to refresh access.",
    });
  });

  it("a 403 on a followed playlist's live read answers the another-account sentence, not Premium", async () => {
    const calls = scriptedSpotify({ l70241theirs: 403 });
    const out = await resume("l70241theirs");
    expect(out).toEqual({ ok: false, error: FORBIDDEN_PLAYLIST });
    expect(calls).not.toContain("PUT /me/player/play");
  });
});
