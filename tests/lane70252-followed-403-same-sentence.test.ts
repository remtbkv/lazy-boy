// Lane 70252 (review of lane 70241, finding 70159-1). The finding asks that Resume answer a followed
// playlist's 403 with the sentence Merge (8362-2) and Subtract (8388-1) give. Lane 70241's test checks
// Resume against the FORBIDDEN_PLAYLIST constant; this one drives all three actions over the same
// scripted 403 and compares their answers to each other, so a change to either side's mapping shows.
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

const rawTrack = (id: string) => ({
  id,
  uri: `spotify:track:${id}`,
  name: `Song ${id}`,
  artists: [{ name: "Artist" }],
  album: { name: "Album", images: [] },
  duration_ms: 200_000,
  type: "track",
});

// GET /playlists/l70252theirs/items answers 403 "Forbidden"; any other playlist read answers one track.
function scriptedSpotify() {
  const calls: string[] = [];
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    const method = init?.method ?? "GET";
    const path = url.pathname.replace("/v1", "");
    calls.push(`${method} ${path}`);
    if (method === "GET" && path === "/playlists/l70252theirs/items") {
      return Response.json({ error: { status: 403, message: "Forbidden" } }, { status: 403 });
    }
    if (method === "GET" && /^\/playlists\/[^/]+\/items$/.test(path)) {
      return Response.json({ items: [{ added_at: null, item: rawTrack("l70252x") }], total: 1, next: null });
    }
    if (method === "GET" && /^\/playlists\/[^/]+$/.test(path)) {
      return Response.json({
        id: "l70252mine",
        name: "Mine",
        description: "",
        owner: { id: "me", display_name: "me" },
        tracks: { total: 1 },
        images: [],
        public: false,
        collaborative: false,
        snapshot_id: "s",
      });
    }
    return new Response("unscripted", { status: 500 });
  });
  return calls;
}

describe("70252: one followed playlist's 403, three actions", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("Merge, Subtract and Resume give the same sentence, and Resume sends no play", async () => {
    const a = await import("@/app/(app)/actions");
    await ownerStore().storePlaylistTracks("l70252mine", [
      { id: "l70252x", uri: "spotify:track:l70252x", title: "x", artist: "Artist", album: "Album", albumImage: null, durationMs: 1 },
    ]);
    scriptedSpotify();
    const merge = await a.mergeAction(process.env.OWNER_UID as string, ["l70252mine", "l70252theirs"]);
    vi.unstubAllGlobals();
    scriptedSpotify();
    const subtract = await a.subtractPreviewAction(process.env.OWNER_UID as string, "l70252mine", [{ id: "l70252theirs", name: "Theirs" }]);
    vi.unstubAllGlobals();
    const calls = scriptedSpotify();
    const resume = await a.resumePlaylistAction(process.env.OWNER_UID as string, "l70252theirs");
    expect(merge.ok).toBe(false);
    expect(subtract).toEqual(merge);
    expect(resume).toEqual(merge);
    expect(calls).not.toContain("PUT /me/player/play");
  });

  // 70241's inner catch maps 403 only and rethrows the rest (`throw e;`). Review mutant R41-a
  // (`e.status !== 404`) passed lane 70241's file: any other refused read would then claim another
  // account. A 400 is used because the client does not retry it.
  it("a 400 on Resume's live read is not called another account's playlist", async () => {
    const { FORBIDDEN_PLAYLIST } = await import("@/lib/spotify/messages");
    const calls: string[] = [];
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
      calls.push(`${init?.method ?? "GET"} ${url.pathname.replace("/v1", "")}`);
      return Response.json({ error: { status: 400, message: "Bad request" } }, { status: 400 });
    });
    const out = (await (await import("@/app/(app)/actions")).resumePlaylistAction(process.env.OWNER_UID as string, "l70252bad")) as {
      ok: boolean;
      error?: string;
    };
    expect(out.ok).toBe(false);
    expect(out.error).not.toBe(FORBIDDEN_PLAYLIST);
    expect(calls).toEqual(["GET /playlists/l70252bad/items"]);
  });
});
