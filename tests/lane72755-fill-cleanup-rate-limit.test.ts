// Lane 72755: a create-and-fill that Spotify rate-limits left the new playlist on Spotify. The cleanup of
// finding 71785-4 went through the client that had just met the 429: Merge's fast one refuses to send while
// the shared cooldown has over 5 s left, and Clean's patient one kept retrying the add past Vercel's 300 s,
// where the function is killed before any cleanup. Known answers, the real Service, Resources and HttpClient
// over a scripted fetch, on fake timers:
// - Merge, the add answers 429 (Retry-After 30) once: one DELETE /me/library for new1, sent once the
//   cooldown is over (30 s) and not before; nothing is left; the error is the 429 ("Try again shortly.");
// - Merge, part-filled (the second batch is refused): the same;
// - Merge, the DELETE itself is rate-limited once: sent again, nothing left;
// - Merge whose source reads took 200 s, then a Retry-After of 100: the wait would end past the action's
//   270 s, so the 429 is answered inside it and the playlist stays (the known limit of the wait);
// - Clean, every add answers 429 (Retry-After 30): the DELETE is sent and the error is back inside 270 s;
// - Clean, two rate-limited adds and then room: the clean goes through, nothing is unfollowed;
// - Clean's late backup (reconcileClean), its add fails: the backup is unfollowed.
// Global fetch is scripted, so nothing reaches Spotify.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Service } from "@/lib/spotify/service";
import { SpotifyError } from "@/lib/spotify/client";
import { refusalText, TRY_AGAIN_SHORTLY } from "@/lib/spotify/messages";
import { cleanPhase1, reconcileClean } from "@/lib/clean/run";
import type { Track } from "@/lib/spotify/types";
import { ownerStore } from "./owner-store";
import { resetStore } from "./adversarial/helpers";

const track = (id: string): Track => ({
  id,
  uri: `spotify:track:${id}`,
  title: id,
  artist: "Artist",
  album: "Album",
  albumImage: null,
  durationMs: 1000,
});

type Call = { at: number; method: string; path: string };
/** `add` and `del` answer the n-th add or unfollow (1-based): seconds of Retry-After, or null for a 2xx. */
function spotify(o: { add?: (n: number) => number | null; del?: (n: number) => number | null; sizes?: Record<string, number> }) {
  const s = { t0: Date.now(), calls: [] as Call[], lists: new Map<string, string[]>(), gone: new Set<string>(), made: 0 };
  let adds = 0;
  let dels = 0;
  const limited = (sec: number) =>
    Response.json({ error: { status: 429, message: "API rate limit exceeded" } }, { status: 429, headers: { "Retry-After": String(sec) } });
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    const method = init?.method ?? "GET";
    const path = url.pathname.replace("/v1", "");
    s.calls.push({ at: Date.now() - s.t0, method, path });
    const items = path.match(/^\/playlists\/([^/]+)\/items$/);
    if (method === "POST" && path === "/me/playlists") {
      const id = `new${++s.made}`;
      s.lists.set(id, []);
      return Response.json({ id }, { status: 201 });
    }
    if (method === "POST" && items) {
      const wait = o.add?.(++adds) ?? null;
      if (wait !== null) return limited(wait);
      s.lists.get(items[1])!.push(...(JSON.parse(String(init?.body)) as { uris: string[] }).uris);
      return Response.json({ snapshot_id: "s" }, { status: 201 });
    }
    if (method === "DELETE" && path === "/me/library") {
      const wait = o.del?.(++dels) ?? null;
      if (wait !== null) return limited(wait);
      s.gone.add(url.searchParams.get("uris")!.replace("spotify:playlist:", ""));
      return new Response(null, { status: 200 });
    }
    return new Response("unscripted", { status: 500 });
  });
  return s;
}
const left = (s: ReturnType<typeof spotify>) => [...s.lists.keys()].filter((id) => !s.gone.has(id));
const unfollows = (s: ReturnType<typeof spotify>) => s.calls.filter((c) => c.method === "DELETE");

/** Runs `p` on the fake clock; when it settled and how. */
async function settle<T>(p: Promise<T>) {
  const t0 = Date.now();
  const out = { at: null as number | null, value: undefined as T | undefined, error: undefined as unknown };
  void p.then(
    (v) => Object.assign(out, { at: Date.now() - t0, value: v }),
    (e: unknown) => Object.assign(out, { at: Date.now() - t0, error: e }),
  );
  for (let i = 0; i < 900 && out.at === null; i++) await vi.advanceTimersByTimeAsync(1000);
  return out;
}

/** The sources' reads answered in place: `n` songs each, after `readMs`. */
function withSources(svc: Service, n: number, readMs = 0) {
  Object.assign(svc.resources, {
    playlist: async (id: string) => ({ id, name: `name-${id}`, snapshot: "s0", trackCount: n }),
    playlistTracksCounted: async (id: string) => {
      if (readMs) await new Promise((r) => setTimeout(r, readMs));
      return { tracks: Array.from({ length: n }, (_, i) => track(`${id}x${i}`)), leftOut: 0 };
    },
  });
  return svc;
}

// client.ts's cooldown is module state on the wall clock: each case starts an hour past the last one's end.
let clock = Date.now();
beforeEach(() => {
  vi.useFakeTimers({ now: clock + 3_600_000 });
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => {
  clock = Date.now();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("72755: a rate-limited Merge removes its unfinished playlist", () => {
  const merge = (n = 2, readMs = 0) => withSources(new Service("t"), n, readMs).mergePlaylists(["a", "b"]);

  it("the add's 429 (Retry-After 30): unfollowed once the cooldown is over, and the answer is the 429", async () => {
    const s = spotify({ add: () => 30 });
    const r = await settle(merge());
    expect(unfollows(s).map((c) => c.path)).toEqual(["/me/library"]);
    expect(unfollows(s)[0].at).toBeGreaterThanOrEqual(30_000);
    expect(unfollows(s)[0].at).toBeLessThan(35_000);
    expect(left(s)).toEqual([]);
    expect(r.error).toMatchObject({ status: 429 });
    const e = r.error as SpotifyError;
    expect(refusalText(e.status, e.message)).toBe(TRY_AGAIN_SHORTLY);
  });

  it("part-filled, the second batch refused: unfollowed", async () => {
    const s = spotify({ add: (n) => (n === 2 ? 30 : null) });
    const r = await settle(merge(80));
    expect(s.lists.get("new1")).toHaveLength(100);
    expect(r.error).toMatchObject({ status: 429 });
    expect(left(s)).toEqual([]);
  });

  it("the unfollow is rate-limited too: sent again after that wait", async () => {
    const s = spotify({ add: () => 30, del: (n) => (n === 1 ? 20 : null) });
    await settle(merge());
    expect(unfollows(s)).toHaveLength(2);
    expect(left(s)).toEqual([]);
  });

  it("a cooldown that ends past the action's time limit is not waited for", async () => {
    const s = spotify({ add: () => 100 });
    const r = await settle(merge(2, 100_000)); // two sources, 200 s of reads
    expect(r.at!).toBeLessThan(270_000);
    expect(r.error).toMatchObject({ status: 429 });
    expect(unfollows(s)).toEqual([]);
  });
});

describe("72755: a rate-limited Clean removes its unfinished playlists inside the function's limit", () => {
  const store = ownerStore();
  const A = track("ca");
  const B = track("cb");
  const C = track("cc");
  beforeEach(async () => {
    await resetStore();
    await store.setLibrarySyncedAt();
    await store.storeSavedTracks([B]); // saved elsewhere: Clean takes it out
    await store.storePlaylistTracks("ct", [A, B, C], "s0");
  });
  const cleaner = () => withSources(new Service("t", true), 0);

  it("every add rate-limited: the unfollow is sent and the 429 answered before 270 s", async () => {
    const s = spotify({ add: () => 30 });
    const r = await settle(cleanPhase1(cleaner(), store, "ct", true));
    expect(r.error).toMatchObject({ status: 429 });
    expect(r.at!).toBeLessThan(270_000);
    expect(s.made).toBe(1);
    expect(left(s)).toEqual([]);
  });

  it("the backup's adds rate-limited: both playlists are unfollowed before 270 s", async () => {
    const s = spotify({ add: (n) => (n === 1 ? null : 100) });
    const r = await settle(cleanPhase1(cleaner(), store, "ct", true));
    expect(r.error).toMatchObject({ status: 429 });
    expect(r.at!).toBeLessThan(270_000);
    expect(s.made).toBe(2);
    expect(left(s)).toEqual([]);
  });

  it("two rate-limited adds, then room: the clean goes through", async () => {
    const s = spotify({ add: (n) => (n <= 2 ? 30 : null) });
    const r = await settle(cleanPhase1(cleaner(), store, "ct", true));
    expect(r.value?.result).toMatchObject({ kept: 2, removed: 1 });
    expect(unfollows(s)).toEqual([]);
    expect(s.lists.get("new1")).toEqual([A.uri, C.uri]);
  });

  it("the late backup's add fails: the backup is unfollowed", async () => {
    const seen = { made: [] as string[], gone: [] as string[] };
    const sp = {
      me: async () => ({ id: "me", displayName: "me", image: null }),
      myPlaylistsAll: async () => [{ id: "ct", name: "Road", ownerId: "me", image: null, trackCount: 2, description: "" }],
      playlist: async () => ({ id: "ct", name: "Road", ownerId: "me", image: null, trackCount: 2, description: "" }),
      playlistTracks: async () => [A, B],
      savedTracksHead: async () => ({ total: 1, topAddedAt: null }),
      savedTracks: async () => [B],
      savedTracksPage: async () => ({ tracks: [B], total: 1, topAddedAt: null, next: null }),
      createPlaylist: async (name: string) => `new-${seen.made.push(name)}`,
      addItems: async () => {
        throw new SpotifyError(429, "limited");
      },
      unfollowPlaylist: async (id: string) => void seen.gone.push(id),
      removeItems: async () => {},
      addItemsAt: async () => {},
      replaceItems: async () => {},
    };
    vi.useRealTimers();
    const ctx = { targetId: "ct", name: "Cleaned: Road", cleanedId: "cleaned", backupId: null, backup: true, backupName: "Dupes removed from: Road", kept: [A, B], removed: [] };
    await expect(reconcileClean(sp as never, store, ctx)).rejects.toMatchObject({ status: 429 });
    expect(seen.made).toEqual(["Dupes removed from: Road"]);
    expect(seen.gone).toEqual(["new-1"]);
  });
});
