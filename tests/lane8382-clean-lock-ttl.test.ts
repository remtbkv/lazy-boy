// Lane 8382, finding 8362-3 (review lane 8362 of 3c98bc1, lane 8358, finding 8313-5). startCleanAction
// holds a store lock so a second click before React disables the button answers "already running"
// instead of making a second cleaned playlist (actions.ts, `store.acquireLock(\`clean:${playlistId}\`,
// 5 * 60 * 1000)`). No test drove it twice: the only caller in tests/ (tests/isolation/authz-registry.ts)
// calls it once, so `acquireLock(..., 0)` passed every test. This starts a second clean of the same
// playlist after the first has made its first Spotify call and 50 ms more have passed. It pins only that
// the lock outlives a clean in progress, not the 5 min value. The control cleans a different playlist at
// the same moment, which runs at main and with TTL 0 alike.
//
// Real startCleanAction -> cleanPhase1 -> Service -> Resources -> HttpClient over a scripted Spotify
// behind a stubbed fetch (the lane8358 harness, cut to the calls a clean makes); the store is the
// throwaway SQLite file from tests/setup.ts. The background reconcile task is stubbed out so nothing runs
// after the fetch stub is removed.
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { copy } from "./copy-text";

vi.mock("next/server", () => ({ after: () => {} }));
vi.mock("next/cache", () => ({ revalidatePath: () => {} }));
vi.mock("next/navigation", () => ({
  unstable_rethrow: () => {},
  redirect: () => {
    throw new Error("REDIRECT /login");
  },
}));
vi.mock("@/lib/tasks/registry", () => ({ runTask: () => ({ id: "task1" }), taskDone: async () => {} }));
vi.mock("@/lib/require-user", async () => {
  const { ownerUid } = await import("./owner-store");
  return { requireActionUser: async () => ({ uid: ownerUid(), admin: true }) };
});
vi.mock("@/lib/auth", async () => {
  const { ownerUid } = await import("./owner-store");
  const t = () => ({ uid: ownerUid(), accessToken: "t" });
  return {
    signIn: async () => {},
    signOut: async () => {},
    spotifyAccessTokenFor: async () => t(),
    readSpotifyAccessToken: async () => t(),
    getValidAccessTokenFor: async () => t(),
  };
});

const CLEAN_BUSY = copy("ER33");
const track = (id: string) => ({ id, uri: `spotify:track:${id}`, title: id, artist: "artist", durationMs: 200_000 });

function scriptedSpotify() {
  const s = { created: [] as { id: string; uris: string[] }[], calls: 0 };
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    const method = init?.method ?? "GET";
    const path = url.pathname.replace("/v1", "");
    s.calls++;
    await new Promise((r) => setTimeout(r, 20)); // one round trip
    if (method === "POST" && path === "/me/playlists") {
      const id = `new${s.created.length + 1}`;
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

// Starts a clean of `firstId`, waits until it has made its first Spotify call plus 50 ms, then starts a
// clean of `secondId`, and runs both to the end.
async function twoCleans(firstId: string, secondId: string) {
  const { ownerStore } = await import("./owner-store");
  const store = ownerStore();
  await store.setLibrarySyncedAt();
  for (const id of new Set([firstId, secondId])) {
    await store.storePlaylistTracks(id, [track("a"), track("a"), track("b")], "snap");
  }
  const { startCleanAction } = await import("@/app/(app)/actions");
  const s = scriptedSpotify();
  const first = startCleanAction(process.env.OWNER_UID as string, firstId, false);
  first.catch(() => {});
  for (let i = 0; i < 1000 && s.calls === 0; i++) await vi.advanceTimersByTimeAsync(1);
  expect(s.calls).toBeGreaterThan(0);
  await vi.advanceTimersByTimeAsync(50);
  const second = startCleanAction(process.env.OWNER_UID as string, secondId, false);
  const both = Promise.all([first, second]);
  await vi.runAllTimersAsync();
  const out = await both;
  console.log(`[8382] outcomes=${JSON.stringify(out)} cleanedPlaylists=${s.created.length}`);
  return { out, s };
}

// 70475-20: load ./owner-store (and so db.ts), make the store's first open and load the actions module once under
// this hook's own timeout, so the first case's 15 s is not spent on the cold start. Lane 70572 alone before this
// hook (load 57-179): case 1 timed out 3 of 3 (15.0-15.7 s). Census 70475 alone: 7.6-8.5 s. With it (load
// 126-136): the hook 6.9-9.3 s, case 1 1.0-1.3 s.
beforeAll(async () => {
  const { ownerStore } = await import("./owner-store");
  await ownerStore().getLastSync();
  await import("@/app/(app)/actions");
}, 120_000);

describe("8362-3: a second clean click a moment after the first", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("answers already running while the first clean is going, and one cleaned playlist is made", async () => {
    const { out, s } = await twoCleans("tgt", "tgt");
    expect(out[0]).toMatchObject({ ok: true, kept: 2 });
    expect(out[1]).toEqual({ ok: false, error: CLEAN_BUSY });
    expect(s.created.length).toBe(1);
  });

  it("control: a clean of another playlist started at the same moment runs", async () => {
    const { out, s } = await twoCleans("tgt", "other");
    expect(out[0]).toMatchObject({ ok: true, kept: 2 });
    expect(out[1]).toMatchObject({ ok: true, kept: 2 });
    expect(s.created.length).toBe(2);
  });
});
