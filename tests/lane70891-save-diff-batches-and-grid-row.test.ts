// Lane 70891 (review of c96dbfa2), landed by lane 70897. Two cases on code behind
// saveCompareDiffAction that no test held after c96dbfa2 deleted the only ones:
// Resources.addItems writes in batches of 100 (resources.ts CHUNK, "Batch playlist writes in chunks
// of 100", CONVENTIONS.md), and recordNewPlaylist puts the new playlist's row in the grid's store
// with its name and song count (actions.ts, "unless we insert its row now").
//
// Real action -> getSpotify -> Service -> Resources -> HttpClient over a scripted fetch; the store
// is the throwaway SQLite file from tests/setup.ts. Harness as tests/lane8317-merge-clamped-name.test.ts.
import { afterEach, describe, expect, it, vi } from "vitest";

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

type Call = { path: string; method: string; body: unknown };
function scriptFetch(id: string) {
  const calls: Call[] = [];
  vi.stubGlobal("fetch", async (url: RequestInfo | URL, init?: RequestInit) => {
    const path = String(url).replace("https://api.spotify.com/v1", "");
    const method = init?.method ?? "GET";
    calls.push({ path, method, body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined });
    if (path === "/me/playlists" && method === "POST") return Response.json({ id }, { status: 201 });
    if (path === `/playlists/${id}/items` && method === "POST") return Response.json({ snapshot_id: "s" }, { status: 201 });
    if (path === "/me" && method === "GET") return Response.json({ id: "me70891" });
    return new Response("unscripted", { status: 500 });
  });
  return calls;
}

const uris = (n: number) => Array.from({ length: n }, (_, i) => `spotify:track:l70891${String(i).padStart(4, "0")}`);

describe("70891: Save compare diff's batches of 100 and its grid row", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("150 songs go to Spotify as one create and two adds of 100 and 50, in order", async () => {
    const calls = scriptFetch("l70891batch");
    const { saveCompareDiffAction } = await import("@/app/(app)/actions");
    const list = uris(150);
    expect(await saveCompareDiffAction(process.env.OWNER_UID as string, "l70891 A minus B", list)).toEqual({ ok: true, count: 150 });
    const writes = calls.filter((c) => c.method === "POST");
    expect(writes.map((c) => c.path)).toEqual(["/me/playlists", "/playlists/l70891batch/items", "/playlists/l70891batch/items"]);
    expect((writes[1].body as { uris: string[] }).uris).toEqual(list.slice(0, 100));
    expect((writes[2].body as { uris: string[] }).uris).toEqual(list.slice(100));
  });

  it("the new playlist is in the grid's store right away, under its name and song count", async () => {
    scriptFetch("l70891grid");
    const { saveCompareDiffAction } = await import("@/app/(app)/actions");
    expect(await saveCompareDiffAction(process.env.OWNER_UID as string, "l70891 C minus D", uris(3))).toEqual({ ok: true, count: 3 });
    const { ownerStore } = await import("./owner-store");
    const row = (await ownerStore().getStoredPlaylists()).find((p) => p.id === "l70891grid");
    expect(row).toMatchObject({ name: "l70891 C minus D", trackCount: 3 });
  });
});
