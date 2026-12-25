// Lane 8467, finding 8388-1 (review 8388 of lane 8381's Merge fix). Subtract reads each pick from the
// cached index and reads a never-cached pick live (playlistTracksCached in (app)/actions.ts). The
// library sync caches owned playlists only (src/lib/sync/library.ts), so a followed playlist is always
// read live, and in development mode Spotify answers 403 for any other account's playlist (GOTCHAS).
// subtractPreviewAction's catch is fail(e), which answers SpotifyError.message: the toast was Spotify's
// raw body, `{"error":{"status":403,...}}`. A 403 on that live read now answers the sentence the
// playlist page and Merge show for the same refusal (FORBIDDEN_PLAYLIST). Controls: owned cached picks
// subtract with no Spotify call, and a 404, a 500 and a 429 on the live read answer their own
// sentences, never the another-account one (lane 8579, finding 8472-1). Since Rem's call 3 (Dec 23,
// 2026) none of them is Spotify's body. The 429 case runs last: it leaves client.ts's module-scoped
// cooldown set.
//
// Real subtractPreviewAction -> getSpotify -> Service -> Resources -> HttpClient over a scripted fetch;
// the store is the throwaway SQLite file from tests/setup.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FORBIDDEN_PLAYLIST, PLAYLIST_GONE, SOMETHING_WENT_WRONG, TRY_AGAIN_SHORTLY } from "@/lib/spotify/messages";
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
const notFoundBody = JSON.stringify({ error: { status: 404, message: "Resource not found" } });
const body = (status: number) => JSON.stringify({ error: { status, message: `status ${status}` } });

// `answers`: playlist id -> the status its /items read answers (403 = another account's playlist in
// development mode). Every other call answers 500, so a cached pick that reached Spotify would fail.
function scriptedSpotify(answers: Record<string, 403 | 404 | 429 | 500>) {
  const calls: string[] = [];
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    const method = init?.method ?? "GET";
    const path = url.pathname.replace("/v1", "");
    calls.push(`${method} ${path}`);
    const m = path.match(/^\/playlists\/([^/]+)\/items$/);
    if (m && method === "GET" && answers[m[1]] === 403) {
      return Response.json({ error: { status: 403, message: "Forbidden" } }, { status: 403 });
    }
    if (m && method === "GET" && answers[m[1]] === 404) {
      return new Response(notFoundBody, { status: 404, headers: { "content-type": "application/json" } });
    }
    const status = m && method === "GET" ? answers[m[1]] : undefined;
    if (status === 429 || status === 500) {
      const headers: Record<string, string> = { "content-type": "application/json" };
      if (status === 429) headers["Retry-After"] = "1";
      return new Response(body(status), { status, headers });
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

describe("8388-1: Subtract with another account's playlist", () => {
  beforeEach(async () => {
    vi.useFakeTimers();
    const owner = ownerStore();
    await owner.storePlaylistTracks("l8467base", [track("l8467a"), track("l8467b")]);
    await owner.storePlaylistTracks("l8467mine", [track("l8467b")]);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("control: owned cached picks subtract without a Spotify call", async () => {
    const calls = scriptedSpotify({});
    const out = await preview("l8467base", [{ id: "l8467mine", name: "Mine" }]);
    expect(out).toMatchObject({ ok: true });
    const ok = out as { kept: { id: string }[]; overlap: { id: string; in?: string }[] };
    expect(ok.kept.map((t) => t.id)).toEqual(["l8467a"]);
    expect(ok.overlap.map((t) => [t.id, t.in])).toEqual([["l8467b", "Mine"]]);
    expect(calls).toEqual([]);
  });

  it("a 403 on a followed pick's live read answers the another-account sentence", async () => {
    const calls = scriptedSpotify({ l8467theirs: 403 });
    const out = await preview("l8467base", [{ id: "l8467theirs", name: "Theirs" }]);
    console.log(`[8467 403] outcome=${JSON.stringify(out)} calls=${calls.length}`);
    expect(out).toEqual({ ok: false, error: FORBIDDEN_PLAYLIST });
  });

  it("control: a 404 on the live read says the playlist no longer exists", async () => {
    // Read before (a stored snapshot): only then is a 404 a deleted playlist (review of lane 72721, item 4).
    await ownerStore().storePlaylistTracks("l8467gone", [], "snap-l8467gone");
    scriptedSpotify({ l8467gone: 404 });
    const out = await preview("l8467base", [{ id: "l8467gone", name: "Gone" }]);
    console.log(`[8467 404] outcome=${JSON.stringify(out)}`);
    expect(out).toEqual({ ok: false, error: PLAYLIST_GONE });
  });

  it("control: a 500 on the live read answers the vague sentence", async () => {
    scriptedSpotify({ l8467err: 500 });
    const out = await preview("l8467base", [{ id: "l8467err", name: "Err" }]);
    console.log(`[8579 500] outcome=${JSON.stringify(out)}`);
    expect(out).toEqual({ ok: false, error: SOMETHING_WENT_WRONG });
  });

  // Last: a 429 leaves client.ts's module-scoped cooldown set.
  it("control: a 429 on the live read says to try again shortly", async () => {
    const calls = scriptedSpotify({ l8467busy: 429 });
    const out = await preview("l8467base", [{ id: "l8467busy", name: "Busy" }]);
    console.log(`[8579 429] outcome=${JSON.stringify(out)} calls=${calls.length}`);
    expect(out).toEqual({ ok: false, error: TRY_AGAIN_SHORTLY });
  });
});
