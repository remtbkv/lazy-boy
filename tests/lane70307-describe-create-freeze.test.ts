// Lane 70307 (finding 70291-10): "Describe a playlist"'s Create refuses in freeze, like the preview
// route, with the route's sentence and before any Spotify call. A preview fetched before freeze began
// must not create a playlist during it. Normal and economy still create (the control). Real action ->
// getSpotify -> Service -> Resources over a scripted fetch; the mode is mocked the way
// lane70290-describe-route.test.ts mocks it; the store is the throwaway SQLite file from tests/setup.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ mode: "normal" as "normal" | "economy" | "freeze", tokenReads: 0 }));

vi.mock("next/server", () => ({ after: () => {} }));
vi.mock("next/navigation", () => ({
  unstable_rethrow: () => {},
  redirect: () => {
    throw new Error("REDIRECT /login");
  },
}));
vi.mock("@/lib/budget/mode", () => ({ currentMode: async () => state.mode }));
vi.mock("@/lib/require-user", async () => {
  const { ownerUid } = await import("./owner-store");
  return { requireActionUser: async () => ({ uid: ownerUid(), admin: true }) };
});
vi.mock("@/lib/auth", async () => {
  const { ownerUid } = await import("./owner-store");
  // 70309-5: every token read is counted, so the freeze case can pin "before the token read".
  const t = async () => {
    state.tokenReads++;
    return { uid: ownerUid(), accessToken: "t" };
  };
  return {
    signIn: async () => {},
    signOut: async () => {},
    spotifyAccessTokenFor: t,
    readSpotifyAccessToken: t,
    getValidAccessTokenFor: t,
  };
});

let calls: { method: string; path: string }[] = [];
function scriptedSpotify() {
  calls = [];
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    const method = init?.method ?? "GET";
    const path = url.pathname.replace("/v1", "");
    calls.push({ method, path });
    if (method === "POST" && path === "/me/playlists") return Response.json({ id: "new70307" }, { status: 201 });
    if (method === "POST" && path === "/playlists/new70307/items") return Response.json({ snapshot_id: "s" }, { status: 201 });
    if (method === "GET" && path === "/me") return Response.json({ id: "me70307" });
    return new Response("unscripted", { status: 500 });
  });
}

const uris = ["spotify:track:f70307a", "spotify:track:f70307b"];

async function create(name: string) {
  const { createDescribedPlaylistAction } = await import("@/app/(app)/actions");
  return createDescribedPlaylistAction(name, uris);
}

beforeEach(() => {
  state.mode = "normal";
  state.tokenReads = 0;
  process.env.ANTHROPIC_API_KEY = "test-key-not-real";
  scriptedSpotify();
});
afterEach(() => vi.unstubAllGlobals());

describe("70307 createDescribedPlaylistAction in freeze", () => {
  it("freeze: refused with the route's sentence, no Spotify call", async () => {
    state.mode = "freeze";
    expect(await create("Frozen 70307")).toEqual({
      ok: false,
      error: "Describe a playlist is paused while the app keeps under its monthly budget.",
    });
    expect(calls).toEqual([]);
    expect(state.tokenReads).toBe(0);
  });

  it("control: normal and economy still create", async () => {
    for (const mode of ["normal", "economy"] as const) {
      state.mode = mode;
      calls = [];
      expect(await create(`Control ${mode} 70307`), mode).toEqual({
        ok: true,
        count: 2,
        name: `Control ${mode} 70307`,
        id: "new70307",
      });
      expect(calls.filter((c) => c.method === "POST").map((c) => c.path), mode).toEqual([
        "/me/playlists",
        "/playlists/new70307/items",
      ]);
    }
    expect(state.tokenReads).toBeGreaterThan(0);
  });
});
