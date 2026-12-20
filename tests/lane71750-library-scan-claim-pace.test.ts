// Lane 71750, 71735 row 7 (finding 8): the client kick's library scan knew only its own process's
// scans and the cron's rescan only sync_state, so a new friend's first Home visit and the next tick
// could scan one library together, each paced at 150 ms. Now the kick takes the cron's claim
// (sync_state.next_rescan_at) before it scans, and both scans space every Spotify call 500 ms apart.
// Real app database for the claim; the user's store is an in-memory stand-in; Spotify is a scripted
// fetch whose every call is stamped with the fake clock.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { UserStore } from "@/lib/db";
import { mintUid } from "@/lib/identity";
import { freshAppDb, seedUser } from "./isolation/harness";

const UID = mintUid("aaaaaaaaaaaa");
const ME = "rem-spotify";
const OWNED = 150;
const LIKED = 120;

vi.mock("@/lib/auth", () => ({
  spotifyAccessTokenFor: async () => "tok",
  getValidAccessTokenFor: async (uid: string) => ({ uid, accessToken: "tok" }),
  tokenForTick: async () => null,
}));
const fake = vi.hoisted(() => ({ store: null as unknown }));
vi.mock("@/lib/db", async (orig) => ({
  ...(await orig<typeof import("@/lib/db")>()),
  forUser: () => fake.store,
  logSpotifyRequest: async () => {},
}));

/** The parts of a UserStore a scan touches, answering at once. `scanHeld`: another scan (the
 *  cron's) holds the user's scan lease. */
function memoryLibrary(o: { scanHeld?: boolean } = {}): UserStore {
  const known: Record<string, unknown> = {
    getLibrarySyncedAt: async () => null,
    getMeId: async () => ME,
    getPlaylistSnapshots: async () => new Map<string, string>(),
    getLikedSignals: async () => ({ total: 0, topAddedAt: null }),
    getSavedSyncedAt: async () => null,
    readSavedRows: async () => [],
    storeSavedTracks: async (t: unknown[]) => t.length,
    storeSavedDiff: async (t: unknown[]) => t.length,
    // Lane 71812 (71740 A5, A6), merged by lane 71758: the scan lease and the Liked fill.
    claimLibraryScan: async () => !o.scanHeld,
    renewLibraryScan: async () => true,
    getLikedFill: async () => null,
    storeLikedFillPage: async (t: unknown[]) => t.length,
  };
  return new Proxy(known, { get: (o, k: string) => o[k] ?? (async () => undefined) }) as unknown as UserStore;
}

const raw = (id: string) => ({
  id,
  name: `song ${id}`,
  uri: `spotify:track:${id}`,
  type: "track",
  artists: [{ name: "artist" }],
  album: { name: "album", images: [] },
  duration_ms: 200_000,
});
const page = (items: unknown[], offset: number, limit: number, total: number, base: string) => ({
  items,
  total,
  next: offset + limit < total ? `https://api.spotify.com/v1${base}&offset=${offset + limit}` : null,
});

let stamps: number[] = [];
function installSpotify() {
  stamps = [];
  vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
    stamps.push(Date.now());
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    const offset = Number(url.searchParams.get("offset") ?? 0);
    const limit = Number(url.searchParams.get("limit") ?? 50);
    if (url.pathname === "/v1/me/playlists") {
      const all = Array.from({ length: OWNED }, (_, i) => ({
        id: `pl-${i}`,
        name: `pl ${i}`,
        owner: { id: ME },
        images: [],
        items: { total: 1 },
        snapshot_id: `s-${i}`,
      }));
      return Response.json(page(all.slice(offset, offset + limit), offset, limit, OWNED, "/me/playlists?limit=50"));
    }
    const m = url.pathname.match(/^\/v1\/playlists\/(pl-\d+)\/items$/);
    if (m) return Response.json(page([{ added_at: "2026-10-01T00:00:00Z", item: raw(`${m[1]}-t`) }], 0, 100, 1, ""));
    if (url.pathname === "/v1/me/tracks") {
      const all = Array.from({ length: LIKED }, (_, i) => ({ added_at: `2026-10-01T00:00:${String(59 - (i % 60)).padStart(2, "0")}Z`, track: raw(`l-${i}`) }));
      return Response.json(page(all.slice(offset, offset + limit), offset, limit, LIKED, `/me/tracks?limit=${limit}`));
    }
    return new Response("not scripted", { status: 404 });
  });
}

/** The most calls any 30 s window [t, t + 30 s) holds. */
function busiest30s(ts: number[]): number {
  const s = [...ts].sort((a, b) => a - b);
  let best = 0;
  for (let i = 0, j = 0; i < s.length; i++) {
    while (j < s.length && s[j] < s[i] + 30_000) j++;
    best = Math.max(best, j - i);
  }
  return best;
}

let db: ReturnType<typeof freshAppDb>;
const q = async (sql: string, args: Record<string, string | number | null> = {}) => (await db.raw().execute({ sql, args })).rows;

beforeEach(async () => {
  vi.resetModules();
  db = freshAppDb();
  await (await import("@/lib/app-db")).getAppMeta("schema_version");
  await seedUser(db.raw(), { uid: UID, status: "active", admin: true });
  fake.store = memoryLibrary();
  installSpotify();
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => {
  vi.useRealTimers();
  db.close();
  vi.unstubAllGlobals();
  // A scan a case left running (the red run's kick past a held claim) must never reach the network.
  vi.stubGlobal("fetch", async () => new Response("no network in this file", { status: 599 }));
  vi.restoreAllMocks();
});

async function runToEnd(done: () => boolean) {
  for (let i = 0; i < 20_000 && !done(); i++) await vi.advanceTimersByTimeAsync(100);
  expect(done()).toBe(true);
}

describe("the client kick's scan (71735 row 7)", () => {
  it("a first scan sends at most 60 calls in any 30 s of the scripted fetch", async () => {
    const { startLibrarySync } = await import("@/lib/playlists-sync");
    const { getTaskFor } = await import("@/lib/tasks/registry");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const r = await startLibrarySync({ uid: UID } as Parameters<typeof startLibrarySync>[0]);
    expect(r.taskId).toBeDefined();
    await runToEnd(() => getTaskFor(r.taskId!, UID)?.status === "done");
    // 3 playlist pages, 150 playlists, the Liked head and its pages: the whole first scan ran.
    expect(stamps.length).toBeGreaterThan(OWNED + 3);
    expect(busiest30s(stamps)).toBeLessThanOrEqual(60);
  });

  it("a kick during a claimed cron rescan returns the running answer and calls nobody", async () => {
    const app = await import("@/lib/app-db");
    const { startLibrarySync } = await import("@/lib/playlists-sync");
    const now = Date.now();
    // The tick's claim (tick.ts maybeRescan): due, taken, held 10 minutes.
    await q("INSERT INTO sync_state (uid, state, next_probe_at) VALUES (:u, 'idle', :n)", { u: UID, n: now });
    expect(await app.claimRescan(UID, now, now + 10 * 60_000)).toBe(true);
    // The cron's scan holds the user's scan lease (tick-deps.ts takeScanLease): that, not the
    // claim's future next_rescan_at, is what answers running (lane 71751 B2).
    fake.store = memoryLibrary({ scanHeld: true });
    const { getTaskFor } = await import("@/lib/tasks/registry");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const r = await startLibrarySync({ uid: UID } as Parameters<typeof startLibrarySync>[0]);
    // Before the claim, the kick scanned anyway: run that scan out inside this case's stub.
    if (r.taskId) await runToEnd(() => getTaskFor(r.taskId!, UID)?.status !== "running" && getTaskFor(r.taskId!, UID)?.status !== "queued");
    expect(r).toEqual({ skipped: "running" });
    expect(stamps).toEqual([]);
  });

  it("71751 B2: a rescan the last cron rescan scheduled 30 min on, with no scan running: the kick scans", async () => {
    // Every cron rescan, done or cut, sets next_rescan_at 30 or 150 minutes on (tick.ts
    // maybeRescan), so the kick's claim misses for that long while nothing runs. Lane 71758
    // (continued by 71830), lane 71751 B2 (Rem, 5:55 AM).
    const { startLibrarySync } = await import("@/lib/playlists-sync");
    const { getTaskFor } = await import("@/lib/tasks/registry");
    const now = Date.now();
    await q("INSERT INTO sync_state (uid, state, next_probe_at, next_rescan_at) VALUES (:u, 'idle', :n, :r)", { u: UID, n: now, r: now + 30 * 60_000 });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const r = await startLibrarySync({ uid: UID } as Parameters<typeof startLibrarySync>[0]);
    if (r.taskId) await runToEnd(() => getTaskFor(r.taskId!, UID)?.status === "done");
    console.log(`71751-B2 scheduled-not-running answer=${JSON.stringify(r.skipped ?? "task")} calls=${stamps.length}`);
    expect(r.skipped).toBeUndefined();
    expect(r.taskId).toBeDefined();
    expect(stamps.length, "the scan reached Spotify").toBeGreaterThan(0);
  });

  it("the kick's claim holds off the cron's rescan, for a user with no queue row yet", async () => {
    const app = await import("@/lib/app-db");
    const { startLibrarySync } = await import("@/lib/playlists-sync");
    const { getTaskFor } = await import("@/lib/tasks/registry");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    expect(await q("SELECT * FROM sync_state")).toEqual([]);
    const r = await startLibrarySync({ uid: UID } as Parameters<typeof startLibrarySync>[0]);
    expect(r.taskId).toBeDefined();
    // The kick made the queue row and holds the claim 10 minutes, so the tick's claim fails.
    expect(await q("SELECT next_rescan_at FROM sync_state WHERE uid = :u", { u: UID })).toEqual([{ next_rescan_at: Date.now() + 10 * 60_000 }]);
    expect(await app.claimRescan(UID, Date.now(), Date.now() + 10 * 60_000)).toBe(false);
    // Run the scan out here, so none of it reaches past this case's fetch stub.
    await runToEnd(() => getTaskFor(r.taskId!, UID)?.status === "done");
  });
});

describe("the cron's rescan (71735 row 7)", () => {
  it("the tick's rescan client and store send at most 60 calls in any 30 s", async () => {
    const { rescanClient } = await import("@/lib/sync/tick");
    const { stepStoreOf } = await import("@/lib/sync/tick-deps");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    let finished = false;
    const scan = stepStoreOf(fake.store as UserStore, ME)
      .rescanLibrary(rescanClient(UID, async () => ({ uid: UID, accessToken: "tok" })), Date.now() + 3_600_000)
      .then(() => {
        finished = true;
      });
    await runToEnd(() => finished);
    await scan;
    expect(stamps.length).toBeGreaterThan(OWNED + 3);
    expect(busiest30s(stamps)).toBeLessThanOrEqual(60);
  });
});
