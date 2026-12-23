// Lane 71812, findings 71740 A5 and A6. A5: a friend with more than about 1,350 likes never
// finished the cron's Liked read: the rescan's 20 s deadline cut it, it wrote nothing, and the next
// rescan started over from the newest page, so library_synced_at stayed null (no Liked Songs in
// search or Clean; since 71752's A7, no Clean at all). Now a Liked read that cannot finish keeps
// what it read (`meta.liked_fill`) and the next rescan carries on from there. A6: the client's
// first-visit scan and the cron's rescan ran at once; now both take the user's scan lease
// (`meta.library_scan_attempt_at`, PLAN §7.7) first.
//
// The clock is simulated: each Spotify call moves Date on by 450 ms (a page's latency plus the
// rescan's 150 ms pace), and each tick's rescan gets the 15 s 71740 measured are left after the
// steps. A fake Spotify for the scan, the owner's throwaway store.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import type { Track } from "@/lib/spotify/types";
import { syncLibrary } from "@/lib/sync/library";
import { cleanPhase1, LIBRARY_NOT_READY } from "@/lib/clean/run";
import { ownerStore } from "./owner-store";
import { resetStore } from "./adversarial/helpers";

type Spotify = Parameters<typeof syncLibrary>[0];

const CALL_MS = 450;
const TICK_LEFT_MS = 15_000;
const T0 = Date.UTC(2026, 11, 19, 12);

const track = (id: string, addedAt: string): Track => ({
  id,
  title: `song ${id}`,
  artist: `artist ${id}`,
  uri: `spotify:track:${id}`,
  album: undefined,
  albumImage: null,
  durationMs: 200_000,
  addedAt,
});
/** `n` likes, newest first, one minute apart. */
const likes = (n: number, prefix = "t") =>
  Array.from({ length: n }, (_, i) => track(`${prefix}${i}`, new Date(Date.UTC(2026, 10, 1) - i * 60_000).toISOString()));

const offsetOf = (cursor: string | null): { offset: number; limit: number } => {
  if (cursor === null) return { offset: 0, limit: 50 };
  const q = new URL(cursor, "https://api.spotify.com/v1/").searchParams;
  return { offset: Number(q.get("offset") ?? 0), limit: Number(q.get("limit") ?? 50) };
};

/** Spotify with one owned playlist and `state.liked` (newest first, mutable between calls). */
function fakeSpotify(state: { liked: Track[] }, playlistTracks: Track[] = [track("pl-t", "2026-01-01T00:00:00Z")]) {
  const calls: string[] = [];
  const tick = () => vi.setSystemTime(Date.now() + CALL_MS);
  const added: string[][] = [];
  const sp = {
    me: async () => {
      tick();
      calls.push("me");
      return { id: "rem-spotify" };
    },
    myPlaylistsAll: async () => {
      tick();
      calls.push("playlists");
      return [{ id: "pl-1", name: "mine", ownerId: "rem-spotify", image: null, trackCount: playlistTracks.length, snapshot: "s1" }];
    },
    playlist: async (id: string) => {
      tick();
      calls.push(`playlist:${id}`);
      return { id, name: "mine", snapshot: "s1" };
    },
    playlistTracks: async (id: string) => {
      tick();
      calls.push(`tracks:${id}`);
      return playlistTracks;
    },
    savedTracksHead: async () => {
      tick();
      calls.push("liked-head");
      return { total: state.liked.length, topAddedAt: state.liked[0]?.addedAt ?? null };
    },
    savedTracksPage: async (cursor: string | null) => {
      tick();
      const { offset, limit } = offsetOf(cursor);
      calls.push(`liked-page:${offset}`);
      const end = offset + limit;
      return {
        tracks: state.liked.slice(offset, end),
        total: state.liked.length,
        // The page's raw item 0, as converge/final's client reports it (lane 71758).
        topAddedAt: state.liked[offset]?.addedAt ?? null,
        next: end < state.liked.length ? `https://api.spotify.com/v1/me/tracks?offset=${end}&limit=${limit}` : null,
      };
    },
    savedTracks: async () => {
      tick();
      calls.push("liked-all");
      return state.liked;
    },
    createPlaylist: async () => {
      calls.push("create");
      return "new-pl";
    },
    addItems: async (_id: string, uris: string[]) => {
      calls.push("add");
      added.push(uris);
    },
  };
  return { sp: sp as unknown as Spotify, calls, added };
}

const likedCalls = (calls: string[]) => calls.filter((c) => c.startsWith("liked-page") || c === "liked-all").length;

/** One cron rescan at `at`, with the time a tick leaves it. */
async function rescan(sp: Spotify, at: number) {
  vi.setSystemTime(at);
  await syncLibrary(sp, ownerStore(), undefined, { meId: "rem-spotify", deadline: at + TICK_LEFT_MS });
}

/** Rescans two minutes apart until the library is stamped; how many it took. */
async function untilSynced(sp: Spotify, from: number, max = 10): Promise<number> {
  for (let i = 0; i < max; i++) {
    await rescan(sp, from + i * 120_000);
    if (await ownerStore().getLibrarySyncedAt()) return i + 1;
  }
  return -1;
}

const storedIds = async () => (await ownerStore().readSavedRows()).map((r) => r.trackId).sort();
const ids = (ts: Track[]) => ts.map((t) => t.id).sort();

beforeEach(async () => {
  await resetStore();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(T0);
});
afterEach(() => {
  vi.useRealTimers();
});

describe("a 3,000-like Liked list over several rescans (71740 A5)", () => {
  it("completes over several ticks, every track stored once, each page read about once", async () => {
    const state = { liked: likes(3000) };
    const { sp, calls } = fakeSpotify(state);
    await rescan(sp, T0);
    // The first tick cannot finish, keeps what it read, and does not stamp the library.
    expect(await ownerStore().getLibrarySyncedAt()).toBeNull();
    const kept = (await storedIds()).length;
    expect(kept).toBeGreaterThan(1000);
    expect(kept).toBeLessThan(3000);

    const ticks = await untilSynced(sp, T0 + 120_000);
    expect(ticks).toBeGreaterThanOrEqual(1);
    const rows = await ownerStore().readSavedRows();
    expect(rows.length).toBe(3000);
    expect(new Set(rows.map((r) => r.trackId)).size).toBe(3000);
    expect(rows.map((r) => r.trackId).sort()).toEqual(ids(state.liked));
    // 3,000 likes are 60 pages of 50; a resumed read overlaps one row a page, and nothing starts
    // over from the newest page.
    expect(likedCalls(calls)).toBeLessThanOrEqual(64);
    expect(calls.filter((c) => c === "liked-page:0").length).toBe(1);
    expect(await ownerStore().getLikedSignals()).toEqual({ total: 3000, topAddedAt: state.liked[0].addedAt });
  });

  it("a rescan after completion makes only the calls the list's change needs", async () => {
    const state = { liked: likes(3000) };
    const { sp, calls } = fakeSpotify(state);
    expect(await untilSynced(sp, T0)).toBeGreaterThan(0);

    // Nothing moved, 30 minutes on: the one-item probe, no page.
    let n = calls.length;
    await rescan(sp, T0 + 60 * 60_000);
    expect(likedCalls(calls.slice(n))).toBe(0);

    // One new like: one page.
    state.liked = [track("new", new Date(T0 + 70 * 60_000).toISOString()), ...state.liked];
    n = calls.length;
    await rescan(sp, T0 + 90 * 60_000);
    expect(calls.slice(n).filter((c) => c.startsWith("liked-page"))).toEqual(["liked-page:0"]);
    expect((await storedIds()).length).toBe(3001);

    // The daily check a day later, nothing moved. converge/final's daily check reads the whole list
    // again (finding 71058-1); merged with this lane's fill (lane 71758) it reads page by page,
    // carries on across rescans, reads the top once, and ends with exactly the list.
    n = calls.length;
    for (let i = 0; i < 10; i++) {
      await rescan(sp, T0 + 26 * 3_600_000 + i * 120_000);
      if (!(await ownerStore().getLikedFill())) break;
    }
    expect(await ownerStore().getLikedFill()).toBeNull();
    expect(calls.slice(n).filter((c) => c === "liked-page:0").length).toBe(1);
    expect(await storedIds()).toEqual(ids(state.liked));
  });

  it("an unlike mid-read loses nothing: every liked track is stored when the read completes, and the next rescan drops the unlike", async () => {
    const state = { liked: likes(3000) };
    const { sp } = fakeSpotify(state);
    await rescan(sp, T0);
    const read = (await storedIds()).length;
    expect(read).toBeGreaterThan(100);
    // Between ticks: unlike a track the read already stored (every row below it moves up one,
    // across the point the read stopped), and unlike one it has not reached.
    const gone = state.liked[100].id;
    state.liked = state.liked.filter((_, i) => i !== 100 && i !== 2900);
    expect(await untilSynced(sp, T0 + 120_000)).toBeGreaterThan(0);
    const stored = new Set(await storedIds());
    expect(state.liked.filter((t) => !stored.has(t.id)).map((t) => t.id)).toEqual([]);

    // The rescans that follow (30 minutes apart) end with exactly the list.
    for (let i = 1; i <= 4; i++) await rescan(sp, T0 + 3_600_000 + i * 30 * 60_000);
    expect(await storedIds()).toEqual(ids(state.liked));
    expect(await storedIds()).not.toContain(gone);
  });

  it("Clean refuses while the read is open and works once it completes, counting a like from the list's last page", async () => {
    const state = { liked: likes(3000) };
    const deep = state.liked[2990];
    const fresh = track("not-liked", "2026-01-02T00:00:00Z");
    const { sp, added } = fakeSpotify(state, [deep, fresh]);
    await rescan(sp, T0);
    await expect(cleanPhase1(sp, ownerStore(), "pl-1", false)).rejects.toThrow(LIBRARY_NOT_READY);
    expect(await untilSynced(sp, T0 + 120_000)).toBeGreaterThan(0);
    const { result } = await cleanPhase1(sp, ownerStore(), "pl-1", false);
    expect(result).toMatchObject({ kept: 1, removed: 1 });
    expect(added.flat()).toEqual([fresh.uri]);
  });
});

describe("one page of the read (liked-diff.ts likedFillStep), known answers", () => {
  it("likes sharing one added_at across pages: each read once, an unliked one in the group deleted only once the group is passed", async () => {
    const { likedFillStep, newLikedFill } = await import("@/lib/liked-diff");
    const r = (id: string, a: string) => ({ trackId: id, addedAt: a });
    const A = "2026-05-01T00:00:00Z";
    const stored = [r("x", A), r("old", "2020-01-01T00:00:00Z"), r("newest-gone", "2027-01-01T00:00:00Z")];
    // Page 1 (offset 0): r0, r1. The stored like newer than the list's newest is gone.
    const s1 = likedFillStep(newLikedFill(5, A), stored, [r("r0", A), r("r1", A)], 0, false);
    expect(s1.upserts.map((x) => x.trackId)).toEqual(["r0", "r1"]);
    expect(s1.deletes).toEqual(["newest-gone"]);
    expect(s1.fill).toMatchObject({ offset: 2, lo: A, tie: ["r0", "r1"] });
    // Page 2 starts one row early (offset 1): r1 again, then r2, r3. "x" shares the second, so it may still come.
    const s2 = likedFillStep(s1.fill, stored, [r("r1", A), r("r2", A), r("r3", A)], 1, false);
    expect(s2.upserts.map((x) => x.trackId)).toEqual(["r2", "r3"]);
    expect(s2.deletes).toEqual([]);
    expect(s2.fill).toMatchObject({ offset: 4, lo: A, tie: ["r0", "r1", "r2", "r3"] });
    // The last page: r3 again, r4. Now "x" and the older "old" are gone.
    const s3 = likedFillStep(s2.fill, stored, [r("r3", A), r("r4", A)], 3, true);
    expect(s3.upserts.map((x) => x.trackId)).toEqual(["r4"]);
    expect(s3.deletes.sort()).toEqual(["old", "x"]);
  });

  it("a stored like inside a covered range and missing from the page is deleted; one below the page waits", async () => {
    const { likedFillStep } = await import("@/lib/liked-diff");
    const r = (id: string, a: string) => ({ trackId: id, addedAt: a });
    const f = { offset: 50, lo: "2026-09-01", tie: ["p"], total: 100, top: "2026-10-01" };
    const stored = [r("p", "2026-09-01"), r("gone", "2026-08-15"), r("later", "2026-07-01"), r("kept", "2026-08-20")];
    const s = likedFillStep(f, stored, [r("p", "2026-09-01"), r("kept", "2026-08-20"), r("q", "2026-08-01")], 49, false);
    expect(s.upserts.map((x) => x.trackId)).toEqual(["q"]);
    expect(s.deletes).toEqual(["gone"]);
    expect(s.fill).toMatchObject({ offset: 52, lo: "2026-08-01", tie: ["q"] });
  });
});

describe("the client's scan and the cron's rescan never run together (71740 A6)", () => {
  it("while one holds the lease the other is refused with no Spotify call; a dead holder's lease lapses", async () => {
    const lib = (await import("@/lib/sync/library")) as Record<string, unknown>;
    expect(typeof lib.takeScanLease).toBe("function");
    const take = lib.takeScanLease as (s: ReturnType<typeof ownerStore>) => Promise<{ renew: () => Promise<boolean>; release: () => Promise<void> } | null>;
    const { stepStoreOf } = await import("@/lib/sync/tick-deps");

    // The client's kick holds it: the cron's rescan answers busy and calls nothing.
    const kick = await take(ownerStore());
    expect(kick).not.toBeNull();
    const cron = fakeSpotify({ liked: likes(10) });
    expect(await stepStoreOf(ownerStore(), "rem-spotify").rescanLibrary(cron.sp, Date.now() + TICK_LEFT_MS)).toBe("busy");
    expect(cron.calls).toEqual([]);
    expect(await take(ownerStore())).toBeNull();

    // Released, the cron runs to the end and lets go.
    await kick!.release();
    expect(await stepStoreOf(ownerStore(), "rem-spotify").rescanLibrary(cron.sp, Date.now() + TICK_LEFT_MS)).toBe("done");
    expect(cron.calls.length).toBeGreaterThan(0);

    // A holder that stops renewing (its instance died) keeps the lease for the 5-minute hold, then
    // loses it, and its late renew fails, so its scan stops at its next page rather than
    // overlapping the new one.
    const dead = await take(ownerStore());
    expect(dead).not.toBeNull();
    vi.setSystemTime(Date.now() + 4 * 60_000);
    expect(await take(ownerStore())).toBeNull();
    vi.setSystemTime(Date.now() + 61_000);
    const next = await take(ownerStore());
    expect(next).not.toBeNull();
    expect(await dead!.renew()).toBe(false);
    expect(await next!.renew()).toBe(true);
    await dead!.release();
    expect(await take(ownerStore())).toBeNull();
    await next!.release();
  });

  it("an unreadable liked_fill is no open read: the next rescan reads from the top and finishes", async () => {
    await ownerStore().storeLikedFillPage([], [], { offset: 50, lo: null, tie: [], total: 3, top: null }, false);
    const { rawClient } = await import("./adversarial/helpers");
    await (await rawClient()).execute("UPDATE meta SET value = 'not json' WHERE key = 'liked_fill'");
    const state = { liked: likes(3) };
    const { sp } = fakeSpotify(state);
    await rescan(sp, T0);
    expect(await storedIds()).toEqual(ids(state.liked));
    expect(await ownerStore().getLikedFill()).toBeNull();
  });

  it("a scan that loses its lease mid-read stops before its next write", async () => {
    const lib = (await import("@/lib/sync/library")) as Record<string, unknown>;
    expect(typeof lib.takeScanLease).toBe("function");
    const state = { liked: likes(500) };
    const { sp } = fakeSpotify(state);
    let renewals = 0;
    await syncLibrary(sp, ownerStore(), undefined, {
      meId: "rem-spotify",
      renew: async () => ++renewals < 3,
    } as Parameters<typeof syncLibrary>[3]);
    expect(await ownerStore().getLibrarySyncedAt()).toBeNull();
    expect((await storedIds()).length).toBeLessThan(150);
  });

  it("the client kick and the server gate test the same key, library_synced_at", () => {
    const page = readFileSync("src/app/(app)/playlists/page.tsx", "utf8");
    const dock = readFileSync("src/app/(app)/history-actions.ts", "utf8");
    const gate = readFileSync("src/lib/playlists-sync.ts", "utf8");
    expect(gate).toContain("store.getLibrarySyncedAt()");
    for (const src of [page, dock]) {
      expect(src).toContain("store.getLibrarySyncedAt()");
      expect(src).not.toContain("store.getPlaylistsSyncedAt()");
    }
  });
});
