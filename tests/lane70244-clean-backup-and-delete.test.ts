// Lane 70244, finding 70159-5 (hand mutants over (app)/actions.ts by lane 70159, unit U3; port of its
// lane70159-delete-and-clean.test.ts). startCleanAction records the backup playlist it made in the store
// (`if (ctx.backupId) await recordNewPlaylist(store, ctx.backupId, ...)`) so "Dupes removed from: X" is in
// the grid at once instead of after the next library scan; with no backup argument it uses the saved
// preference (default on). deletePlaylistAction treats only a 404 as "already gone" (drop the row, start
// a background resync) and any other Spotify failure as a failure that leaves the row; on success it drops
// the row and starts no resync. deletePlaylistAction has no caller under src/ today; these cases pin it as
// it is. No test covered any of this, so a dropped backup row, Clean ignoring the preference, a 403 taken
// for "already gone", a dropped row delete and a resync on every delete all passed the suite.
//
// Real actions -> Service -> Resources -> HttpClient over a scripted fetch; the store is the throwaway
// SQLite file from tests/setup.ts. The task registry is stubbed (as lane 8382 does) so the background
// resync and reconcile are counted, not run.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ownerStore } from "./owner-store";

const tasks = vi.hoisted(() => ({ started: [] as string[] }));

vi.mock("next/server", () => ({ after: () => {} }));
vi.mock("next/navigation", () => ({
  unstable_rethrow: () => {},
  redirect: () => {
    throw new Error("REDIRECT /login");
  },
}));
vi.mock("@/lib/tasks/registry", () => ({
  runTask: (kind: string) => {
    tasks.started.push(kind);
    return { id: `task${tasks.started.length}` };
  },
  taskDone: async () => {},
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

const track = (id: string) => ({ id, uri: `spotify:track:${id}`, title: id, artist: "artist", durationMs: 200_000 });

// `del`: the status DELETE /playlists/<id>/followers answers. Clean's create/add/read are scripted as in
// lane 8382's harness.
function scriptedSpotify(del = 200) {
  const s = { created: [] as { id: string; uris: string[] }[], calls: [] as string[] };
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    const method = init?.method ?? "GET";
    const path = url.pathname.replace("/v1", "");
    s.calls.push(`${method} ${path}`);
    if (method === "DELETE" && /^\/playlists\/[^/]+\/followers$/.test(path)) {
      return del === 200
        ? new Response(null, { status: 200 })
        : Response.json({ error: { status: del, message: `status ${del}` } }, { status: del });
    }
    if (method === "POST" && path === "/me/playlists") {
      const id = `l70244new${s.created.length + 1}`;
      s.created.push({ id, uris: [] });
      return Response.json({ id, name: "Cleaned" }, { status: 201 });
    }
    const m = path.match(/^\/playlists\/([^/]+)(\/items)?$/);
    if (m && method === "POST" && m[2]) {
      const body = JSON.parse(String(init?.body ?? "{}")) as { uris: string[] };
      s.created.find((c) => c.id === m[1])?.uris.push(...body.uris);
      return Response.json({ snapshot_id: "s" }, { status: 201 });
    }
    if (m && method === "GET" && !m[2]) {
      return Response.json({
        id: m[1],
        name: "Target",
        description: "",
        owner: { id: "me", display_name: "me" },
        tracks: { total: 3 },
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

async function settle<T>(p: Promise<T>): Promise<T> {
  await vi.runAllTimersAsync();
  return p;
}

const storedIds = async () => (await ownerStore().getStoredPlaylists()).map((p) => p.id);

describe("70244 (70159-5): Delete playlist", () => {
  beforeEach(async () => {
    vi.useFakeTimers();
    tasks.started = [];
    await ownerStore().upsertStoredPlaylist({ id: "l70244del", name: "Del", ownerId: "me", image: null, trackCount: 1 });
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("a delete Spotify accepts drops the row and starts no resync", async () => {
    const { deletePlaylistAction } = await import("@/app/(app)/actions");
    scriptedSpotify(200);
    const out = await settle(deletePlaylistAction("l70244del"));
    expect(out).toEqual({ ok: true, alreadyGone: false });
    expect(await storedIds()).not.toContain("l70244del");
    expect(tasks.started).toEqual([]);
  });

  it("a 404 (already gone) drops the row and starts one resync", async () => {
    const { deletePlaylistAction } = await import("@/app/(app)/actions");
    scriptedSpotify(404);
    const out = await settle(deletePlaylistAction("l70244del"));
    expect(out).toEqual({ ok: true, alreadyGone: true });
    expect(await storedIds()).not.toContain("l70244del");
    expect(tasks.started).toEqual(["sync-backend"]);
  });

  it("a 403 is a failure: the playlist stays in the grid", async () => {
    const { deletePlaylistAction } = await import("@/app/(app)/actions");
    scriptedSpotify(403);
    const out = await settle(deletePlaylistAction("l70244del"));
    expect(out.ok).toBe(false);
    expect(await storedIds()).toContain("l70244del");
    expect(tasks.started).toEqual([]);
  });
});

describe("70244 (70159-5): Clean's backup playlist", () => {
  beforeEach(async () => {
    vi.useFakeTimers();
    tasks.started = [];
    const store = ownerStore();
    await store.setLibrarySyncedAt();
    // "b" is a liked song, so Clean removes it and (backing up) saves it to the backup playlist.
    await store.storeSavedTracks([track("b")]);
    for (const id of ["l70244tgt", "l70244tgt2", "l70244tgt3"]) {
      await store.storePlaylistTracks(id, [track("a"), track("b")], "snap");
    }
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("a clean with backup on records the backup playlist, so it is in the grid at once", async () => {
    const { startCleanAction } = await import("@/app/(app)/actions");
    const s = scriptedSpotify();
    const out = await settle(startCleanAction("l70244tgt", true));
    expect(out).toMatchObject({ ok: true, kept: 1, removed: 1 });
    expect(s.created.length).toBe(2);
    const backup = s.created.find((c) => c.uris.includes("spotify:track:b"));
    expect(backup).toBeDefined();
    const stored = await storedIds();
    for (const c of s.created) expect(stored).toContain(c.id);
  });

  it("with no backup choice it uses the saved preference (default on): a backup playlist is made", async () => {
    const { startCleanAction } = await import("@/app/(app)/actions");
    const s = scriptedSpotify();
    const out = await settle(startCleanAction("l70244tgt2"));
    expect(out).toMatchObject({ ok: true, kept: 1, removed: 1 });
    expect(s.created.length).toBe(2);
  });

  it("control: an explicit no-backup makes the cleaned playlist only, and records it", async () => {
    const { startCleanAction } = await import("@/app/(app)/actions");
    const s = scriptedSpotify();
    const out = await settle(startCleanAction("l70244tgt3", false));
    expect(out).toMatchObject({ ok: true, kept: 1, removed: 1 });
    expect(s.created.length).toBe(1);
    expect(await storedIds()).toContain(s.created[0].id);
  });
});
