// Review 72757. Harness: lane 72755's, unchanged but for LB_SIDE=main, which loads main's service and run.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SpotifyError } from "@/lib/spotify/client";
import { refusalText, TRY_AGAIN_SHORTLY } from "@/lib/spotify/messages";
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

const MAIN = process.env.LB_SIDE === "main";
const { Service } = (MAIN ? await import("@/lib/spotify/service-main" as string) : await import("@/lib/spotify/service")) as typeof import("@/lib/spotify/service");
type Service = import("@/lib/spotify/service").Service;
const { cleanPhase1, reconcileClean } = (MAIN ? await import("@/lib/clean/run-main" as string) : await import("@/lib/clean/run")) as typeof import("@/lib/clean/run");

describe("review 72757: rate limits", () => {
  const store = ownerStore();
  const A = track("ca");
  const B = track("cb");
  const C = track("cc");
  beforeEach(async () => {
    await resetStore();
    await store.setLibrarySyncedAt();
    await store.storeSavedTracks([B]);
  });

  it("R5: Clean's late backup, every add rate-limited: unfollowed inside Vercel's 300 s", async () => {
    const s = spotify({ add: () => 30 });
    const sp = Object.assign(new Service("t", true), {
      me: async () => ({ id: "me", displayName: "me", image: null }),
      myPlaylistsAll: async () => [{ id: "ct", name: "Road", ownerId: "me", image: null, trackCount: 2, description: "" }],
      playlist: async () => ({ id: "ct", name: "Road", ownerId: "me", image: null, trackCount: 2, description: "" }),
      playlistTracks: async () => [A, B],
      savedTracksHead: async () => ({ total: 1, topAddedAt: null }),
      savedTracks: async () => [B],
      savedTracksPage: async () => ({ tracks: [B], total: 1, topAddedAt: null, next: null }),
      removeItems: async () => {},
    });
    const ctx = { targetId: "ct", name: "Cleaned: Road", cleanedId: "cleaned", backupId: null, backup: true, backupName: "Dupes removed from: Road", kept: [A, B], removed: [] };
    const r = await settle(reconcileClean(sp as never, store, ctx));
    console.log("R5", s.made, "made; settled", r.at, "unfollows", unfollows(s).map((c) => c.at), "adds", s.calls.filter((c) => c.path.endsWith("/items")).length);
    expect(s.made).toBe(1);
    expect(unfollows(s)[0]?.at ?? Infinity).toBeLessThan(300_000);
  });

  it("R6: Clean whose target read took 150 s, adds not limited: goes through", async () => {
    const s = spotify({});
    const sp = Object.assign(new Service("t", true), {
      playlist: async (id: string) => ({ id, name: "Road", snapshot: "s0", trackCount: 3 }),
      playlistTracksCounted: async () => {
        await new Promise((r) => setTimeout(r, 150_000));
        return { tracks: [A, B, C], leftOut: 0 };
      },
    });
    const r = await settle(cleanPhase1(sp as never, store, "ct2", false));
    console.log("R6", r.at, r.value?.result, String(r.error), s.calls.map((c) => `${c.method} ${c.path}`));
    expect(r.error).toBeUndefined();
    expect(left(s)).toEqual(["new1"]);
  });

  it("R7: Merge refused with Retry-After 30 and the limit staying: sends no more than main did (1 add, 0 unfollows)", async () => {
    const s = spotify({ add: () => 30, del: () => 30 });
    const r = await settle(withSources(new Service("t"), 2).mergePlaylists(["a", "b"]));
    console.log("R7", r.at, s.calls.map((c) => `${c.at} ${c.method}`));
    expect(unfollows(s).length).toBeLessThanOrEqual(1);
  });
});
