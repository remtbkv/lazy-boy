// Lane 70682 (hand mutants over (app)/actions.ts since lane 70159). createDescribedPlaylistAction
// (lane 70290) is held by lane70290-describe-create.test.ts and lane70307's freeze case, but five of its
// lines survived every test: the boundary of the 500-song cap (a rule's `limit` may be 500, ai/rule.ts
// MAX_LIMIT, so a preview can hand Create exactly 500), the end anchor and the string check of the uri
// shape, the per-title lock key, and the grid row written after the create (recordNewPlaylist; the
// comment above it says a new playlist is otherwise invisible until the next library sync).
// Harness as lane70290-describe-create.test.ts: real action -> getSpotify -> Service -> Resources over a
// scripted fetch; the store is the throwaway SQLite file from tests/setup.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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

let calls: string[] = [];
let created = 0;
function scriptedSpotify() {
  calls = [];
  created = 0;
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    const method = init?.method ?? "GET";
    const path = url.pathname.replace("/v1", "");
    calls.push(`${method} ${path}`);
    // A round trip, so two creates started together overlap.
    await new Promise((r) => setTimeout(r, 20));
    if (method === "POST" && path === "/me/playlists") {
      created++;
      return Response.json({ id: `l70682new${created}` }, { status: 201 });
    }
    if (method === "POST" && /^\/playlists\/[^/]+\/items$/.test(path)) return Response.json({ snapshot_id: "s" }, { status: 201 });
    if (method === "GET" && path === "/me") return Response.json({ id: "me70682" });
    return new Response("unscripted", { status: 500 });
  });
}

const uris = (n: number, tag = "a") =>
  Array.from({ length: n }, (_, i) => `spotify:track:l70682${tag}${String(i).padStart(4, "0")}`);

async function actions() {
  return import("@/app/(app)/actions");
}

beforeEach(() => {
  process.env.ANTHROPIC_API_KEY = "test-key-not-real";
  scriptedSpotify();
});
afterEach(() => {
  delete process.env.ANTHROPIC_API_KEY;
  vi.unstubAllGlobals();
});

describe("70682: createDescribedPlaylistAction past lane 70290's cases", () => {
  it("a preview of exactly 500 songs (a rule's largest limit) is created, in five batches", async () => {
    const r = await (await actions()).createDescribedPlaylistAction("Five hundred l70682", uris(500));
    expect(r).toMatchObject({ ok: true, count: 500 });
    expect(calls.filter((c) => /^POST \/playlists\/.*\/items$/.test(c))).toHaveLength(5);
  });

  it("the new playlist is in the grid's store right away, under its name and count", async () => {
    const r = await (await actions()).createDescribedPlaylistAction("Grid row l70682", uris(3, "g"));
    expect(r).toMatchObject({ ok: true, count: 3 });
    const row = (await ownerStore().getStoredPlaylists()).find((p) => p.id === (r as { id: string }).id);
    expect(row).toMatchObject({ name: "Grid row l70682", trackCount: 3 });
  });

  it("two different described playlists created at once both run (the lock is per title)", async () => {
    const { createDescribedPlaylistAction } = await actions();
    const out = await Promise.all([
      createDescribedPlaylistAction("First l70682", uris(1, "f")),
      createDescribedPlaylistAction("Second l70682", uris(1, "s")),
    ]);
    expect(out.map((o) => o.ok)).toEqual([true, true]);
    expect(created).toBe(2);
  });

  it("a track uri with anything after its id, or a uri that is not a string, is refused before any call", async () => {
    const { createDescribedPlaylistAction } = await actions();
    for (const bad of [["spotify:track:l70682x/../episode"], [["spotify:track:l70682y"]]]) {
      const r = await createDescribedPlaylistAction("Bad l70682", bad as unknown as string[]);
      expect(r, JSON.stringify(bad)).toEqual({ ok: false, error: "That list has something in it that isn't a song." });
    }
    expect(calls).toEqual([]);
  });
});
