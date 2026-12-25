// Lane 8381, finding 8362-2 (copied from review 8362's red test lane8362-merge-403-message.test.ts and
// extended). Merge reads each source live (Service.mergePlaylists: the playlist object, then its
// tracks), and in development mode Spotify answers 403 for any other account's playlist (GOTCHAS). The
// dock offers every stored playlist, followed ones included, and mergeAction's catch is fail(e), which
// answers SpotifyError.message: the toast was Spotify's raw body, `{"error":{"status":403,...}}`. A 403
// on a source read now answers the sentence the playlist page shows for the same refusal
// (FORBIDDEN_PLAYLIST). A 403 on Merge's own create is not a source read and must not claim another
// account. Controls: two owned playlists merge, and the create's 403 keeps its old answer. Lane 8468
// (finding 8388-2): a deleted source's 404 is not another account either, so the mapping holds to 403 only.
// Lane 8580 (finding 8472-2, from review 8472's lane8472-merge-source-other-status.test.ts): a 404 on a
// source's tracks, a 500 and a 429 on a source's object keep their answer too, so a check widened to
// `e.status >= 400 && e.status !== 404` fails a case. The 429 case runs last: it leaves client.ts's
// module-scoped cooldown set.
//
// Real mergeAction -> getSpotify -> Service -> Resources -> HttpClient over a scripted fetch; the store
// is the throwaway SQLite file from tests/setup.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FORBIDDEN_PLAYLIST } from "@/lib/spotify/messages";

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

const uri = (id: string) => `spotify:track:${id}`;
const rawTrack = (u: string) => ({
  id: u.split(":")[2],
  uri: u,
  name: u,
  artists: [{ name: "artist" }],
  album: { name: "al", images: [] },
  duration_ms: 200_000,
  type: "track",
});
const forbidden = () => Response.json({ error: { status: 403, message: "Forbidden" } }, { status: 403 });
const notFound = () => Response.json({ error: { status: 404, message: "Resource not found" } }, { status: 404 });
const failing = (status: number) =>
  Response.json(
    { error: { status, message: `status ${status}` } },
    { status, headers: status === 429 ? { "Retry-After": "1" } : {} },
  );

// `refuse`: which call answers 403. "items:<id>" = that playlist's tracks, "playlist:<id>" = that
// playlist object (both another account's, in development mode), "create" = POST /me/playlists.
// `missing`: which source read answers 404 (a deleted playlist), same keys as `refuse`.
// `fail`: source read key (same keys as `missing`) -> the other status that read answers.
function scriptedSpotify(
  playlists: Record<string, string[]>,
  refuse: string[],
  missing: string[] = [],
  fail: Record<string, number> = {},
) {
  const s = { created: [] as { id: string; uris: string[] }[] };
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    const method = init?.method ?? "GET";
    const path = url.pathname.replace("/v1", "");
    if (method === "POST" && path === "/me/playlists") {
      if (refuse.includes("create")) return forbidden();
      const id = `new${s.created.length + 1}`;
      s.created.push({ id, uris: [] });
      return Response.json({ id }, { status: 201 });
    }
    const m = path.match(/^\/playlists\/([^/]+)(\/items)?$/);
    if (m && method === "POST" && m[2]) {
      const body = JSON.parse(String(init?.body ?? "{}")) as { uris: string[] };
      s.created.find((c) => c.id === m[1])?.uris.push(...body.uris);
      return Response.json({ snapshot_id: "s" }, { status: 201 });
    }
    if (m && method === "GET" && m[2]) {
      if (refuse.includes(`items:${m[1]}`)) return forbidden();
      if (missing.includes(`items:${m[1]}`)) return notFound();
      if (fail[`items:${m[1]}`]) return failing(fail[`items:${m[1]}`]);
      const items = playlists[m[1]] ?? [];
      return Response.json({ items: items.map((u) => ({ added_at: null, item: rawTrack(u) })), total: items.length, next: null });
    }
    if (m && method === "GET") {
      if (refuse.includes(`playlist:${m[1]}`)) return forbidden();
      if (missing.includes(`playlist:${m[1]}`)) return notFound();
      if (fail[`playlist:${m[1]}`]) return failing(fail[`playlist:${m[1]}`]);
      return Response.json({
        id: m[1],
        name: m[1].toUpperCase(),
        description: "",
        owner: { id: "me", display_name: "x" },
        tracks: { total: (playlists[m[1]] ?? []).length },
        images: [],
        public: false,
        collaborative: false,
        snapshot_id: "snap",
      });
    }
    return new Response("unscripted", { status: 500 });
  });
  return s;
}

async function merge(ids: string[]) {
  const { mergeAction } = await import("@/app/(app)/actions");
  const run = mergeAction(process.env.OWNER_UID as string, ids);
  await vi.runAllTimersAsync();
  return run;
}

describe("8362-2: Merge with another account's playlist", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("control: two owned playlists merge", async () => {
    const s = scriptedSpotify({ aaa: [uri("a1")], bbb: [uri("b1")] }, []);
    expect(await merge(["aaa", "bbb"])).toMatchObject({ ok: true, count: 2 });
    expect(s.created).toHaveLength(1);
  });

  it("a 403 on a followed playlist's tracks answers the another-account sentence", async () => {
    const s = scriptedSpotify({ aaa: [uri("a1")], theirs: [uri("t1")] }, ["items:theirs"]);
    const out = await merge(["aaa", "theirs"]);
    console.log(`[8381 items] outcome=${JSON.stringify(out)} playlistsCreated=${s.created.length}`);
    expect(out).toEqual({ ok: false, error: FORBIDDEN_PLAYLIST });
    expect(s.created).toHaveLength(0);
  });

  it("a 403 on a followed playlist's object answers the another-account sentence", async () => {
    const s = scriptedSpotify({ theirs: [uri("t1")], aaa: [uri("a1")] }, ["playlist:theirs"]);
    const out = await merge(["theirs", "aaa"]);
    console.log(`[8381 playlist] outcome=${JSON.stringify(out)} playlistsCreated=${s.created.length}`);
    expect(out).toEqual({ ok: false, error: FORBIDDEN_PLAYLIST });
    expect(s.created).toHaveLength(0);
  });

  it("control: a 403 on Merge's own create does not claim another account", async () => {
    const s = scriptedSpotify({ aaa: [uri("a1")], bbb: [uri("b1")] }, ["create"]);
    const out = await merge(["aaa", "bbb"]);
    console.log(`[8381 create] outcome=${JSON.stringify(out)}`);
    expect(out.ok).toBe(false);
    expect((out as { error: string }).error).not.toBe(FORBIDDEN_PLAYLIST);
    expect(s.created).toHaveLength(0);
  });

  it("control: a 404 on a deleted playlist's object does not claim another account", async () => {
    const s = scriptedSpotify({ aaa: [uri("a1")] }, [], ["playlist:gone"]);
    const out = await merge(["aaa", "gone"]);
    console.log(`[8468 source 404] outcome=${JSON.stringify(out)} playlistsCreated=${s.created.length}`);
    expect(out.ok).toBe(false);
    expect((out as { error: string }).error).not.toBe(FORBIDDEN_PLAYLIST);
    expect(s.created).toHaveLength(0);
  });

  it("control: a 404 on a deleted playlist's tracks does not claim another account", async () => {
    const s = scriptedSpotify({ aaa: [uri("a1")] }, [], ["items:gone"]);
    const out = await merge(["aaa", "gone"]);
    console.log(`[8580 items 404] outcome=${JSON.stringify(out)} playlistsCreated=${s.created.length}`);
    expect(out.ok).toBe(false);
    expect((out as { error: string }).error).not.toBe(FORBIDDEN_PLAYLIST);
    expect(s.created).toHaveLength(0);
  });

  it("control: a 500 on a source's object does not claim another account", async () => {
    const s = scriptedSpotify({ aaa: [uri("a1")] }, [], [], { "playlist:err": 500 });
    const out = await merge(["aaa", "err"]);
    console.log(`[8580 playlist 500] outcome=${JSON.stringify(out)} playlistsCreated=${s.created.length}`);
    expect(out.ok).toBe(false);
    expect((out as { error: string }).error).not.toBe(FORBIDDEN_PLAYLIST);
    expect(s.created).toHaveLength(0);
  });

  // Last: a 429 leaves client.ts's module-scoped cooldown set for any case after it.
  it("control: a 429 on a source's object does not claim another account", async () => {
    const s = scriptedSpotify({ aaa: [uri("a1")] }, [], [], { "playlist:busy": 429 });
    const out = await merge(["aaa", "busy"]);
    console.log(`[8580 playlist 429] outcome=${JSON.stringify(out)} playlistsCreated=${s.created.length}`);
    expect(out.ok).toBe(false);
    expect((out as { error: string }).error).not.toBe(FORBIDDEN_PLAYLIST);
    expect(s.created).toHaveLength(0);
  });
});
