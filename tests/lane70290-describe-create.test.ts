// Lane 70290, "Describe a playlist": Create (invariant 3). Nothing touches Spotify until the user
// presses Create; Create is the existing createFromUris path (resources.ts createPlaylist + batched
// addItems), gated by requireActionUser like every mutation, off without the key, and it refuses a
// uri list the preview could not have produced. Real action -> getSpotify -> Service -> Resources
// over a scripted fetch; the store is the throwaway SQLite file from tests/setup.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ signedIn: true }));

vi.mock("next/server", () => ({ after: () => {} }));
vi.mock("next/navigation", () => ({
  unstable_rethrow: () => {},
  redirect: () => {
    throw new Error("REDIRECT /login");
  },
}));
vi.mock("@/lib/require-user", async () => {
  const { ownerUid } = await import("./owner-store");
  return {
    requireActionUser: async () =>
      state.signedIn ? { uid: ownerUid(), admin: true } : { ok: false, error: "Not authenticated" },
  };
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

let calls: { method: string; path: string; body: unknown }[] = [];
function scriptedSpotify() {
  calls = [];
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    const method = init?.method ?? "GET";
    const path = url.pathname.replace("/v1", "");
    calls.push({ method, path, body: init?.body ? JSON.parse(String(init.body)) : null });
    if (method === "POST" && path === "/me/playlists") return Response.json({ id: "new70290" }, { status: 201 });
    if (method === "POST" && path === "/playlists/new70290/items") return Response.json({ snapshot_id: "s" }, { status: 201 });
    if (method === "GET" && path === "/me") return Response.json({ id: "me70290" });
    return new Response("unscripted", { status: 500 });
  });
}

const uris = (n: number) => Array.from({ length: n }, (_, i) => `spotify:track:c70290${String(i).padStart(4, "0")}`);

async function create(name: string, list: string[]) {
  const { createDescribedPlaylistAction } = await import("@/app/(app)/actions");
  return createDescribedPlaylistAction(name, list);
}

beforeEach(() => {
  state.signedIn = true;
  process.env.ANTHROPIC_API_KEY = "test-key-not-real";
  scriptedSpotify();
});
afterEach(() => vi.unstubAllGlobals());

describe("70290 createDescribedPlaylistAction", () => {
  it("creates the playlist and adds the songs in batches of 100", async () => {
    const r = await create("Long liked songs", uris(150));
    expect(r).toEqual({ ok: true, count: 150, name: "Long liked songs", id: "new70290" });
    const writes = calls.filter((c) => c.method === "POST");
    expect(writes.map((c) => c.path)).toEqual(["/me/playlists", "/playlists/new70290/items", "/playlists/new70290/items"]);
    expect((writes[0].body as { name: string }).name).toBe("Long liked songs");
    expect((writes[1].body as { uris: string[] }).uris).toHaveLength(100);
    expect((writes[2].body as { uris: string[] }).uris).toHaveLength(50);
  });

  it("signed out: refused by the gate, no Spotify call", async () => {
    state.signedIn = false;
    expect(await create("x", uris(1))).toEqual({ ok: false, error: "Not authenticated" });
    expect(calls).toEqual([]);
  });

  it("off without the key, like the preview", async () => {
    delete process.env.ANTHROPIC_API_KEY;
    const r = await create("x", uris(1));
    expect(r.ok).toBe(false);
    expect(calls).toEqual([]);
  });

  it("refuses an empty list, more than 500 songs, a non-track uri and a blank name before any call", async () => {
    for (const [name, list] of [
      ["x", []],
      ["x", uris(501)],
      ["x", ["spotify:episode:abc"]],
      ["x", ["https://evil.example/track"]],
      ["   ", uris(1)],
    ] as const) {
      const r = await create(name, [...list]);
      expect(r.ok, `${name} ${list.length}`).toBe(false);
    }
    expect(calls).toEqual([]);
  });

  it("drops repeated uris and trims the name to Spotify's 100 characters", async () => {
    const r = await create(`  ${"n".repeat(120)}  `, ["spotify:track:c70290dup", "spotify:track:c70290dup"]);
    expect(r).toMatchObject({ ok: true, count: 1, name: "n".repeat(100) });
  });
});
