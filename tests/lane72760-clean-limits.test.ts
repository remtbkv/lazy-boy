// Lane 72760, review 72757's findings 2, 3 and 6, the cases tests/review72757-*.test.ts do not reach. Known answers:
// - Clean's reads took 150 s and every add is rate-limited (Retry-After 30): one add, no second one (the resend
//   limit is 140 s), the playlist unfollowed at about 180 s;
// - Phase 2 counts its limits from Phase 1's start, 150 s before it: the late backup's refused add is not sent
//   again, and the unfollow goes out 30 s later; started 265 s before it, no backup is created at all;
// - openDays counts the rows the history payload already listed for the opened day.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanPhase1, reconcileClean } from "@/lib/clean/run";
import { openDays, type PlayRow } from "@/lib/optimistic-play";
import { Service } from "@/lib/spotify/service";
import type { Track } from "@/lib/spotify/types";
import { resetStore } from "./adversarial/helpers";
import { ownerStore } from "./owner-store";

const track = (id: string): Track => ({
  id, uri: `spotify:track:${id}`, title: id, artist: "Artist", album: "Album", albumImage: null, durationMs: 1000,
});
const A = track("ca");
const B = track("cb");

/** Every add answers 429 with Retry-After 30; a create and an unfollow succeed. */
function limitedAdds() {
  const t0 = Date.now();
  const calls: { at: number; call: string }[] = [];
  vi.stubGlobal("fetch", async (input: string | URL, init?: RequestInit) => {
    const path = new URL(String(input)).pathname.replace("/v1", "");
    calls.push({ at: Date.now() - t0, call: `${init?.method ?? "GET"} ${path}` });
    if (path === "/me/playlists") return Response.json({ id: "new" }, { status: 201 });
    if (path.endsWith("/followers")) return new Response(null, { status: 200 });
    return Response.json({ error: { status: 429, message: "limited" } }, { status: 429, headers: { "Retry-After": "30" } });
  });
  return calls;
}
async function settle(p: Promise<unknown>) {
  let error: unknown;
  let done = false;
  void p.then(() => (done = true), (e: unknown) => { error = e; done = true; });
  for (let i = 0; i < 400 && !done; i++) await vi.advanceTimersByTimeAsync(1000);
  expect(done).toBe(true);
  return error;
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

describe("72760: Clean's limits count from Phase 1's start", () => {
  const store = ownerStore();
  beforeEach(async () => {
    await resetStore();
    await store.setLibrarySyncedAt();
    await store.storeSavedTracks([B]);
  });

  it("150 s of reads, then every add refused: one add, and the playlist is unfollowed", async () => {
    const calls = limitedAdds();
    const sp = Object.assign(new Service("t", true), {
      playlist: async (id: string) => ({ id, name: "Road", snapshot: "s0", trackCount: 2 }),
      playlistTracksCounted: async () => {
        await new Promise((r) => setTimeout(r, 150_000));
        return { tracks: [A, B], leftOut: 0 };
      },
    });
    expect(await settle(cleanPhase1(sp as never, store, "ct", false))).toMatchObject({ status: 429 });
    expect(calls.map((c) => c.call)).toEqual(["POST /me/playlists", "POST /playlists/new/items", "DELETE /playlists/new/followers"]);
    expect(calls[2].at).toBeGreaterThanOrEqual(180_000);
    expect(calls[2].at).toBeLessThan(185_000);
  });

  const phase2 = (beganAgo: number) => {
    const road = { id: "ct", name: "Road", ownerId: "me", image: null, trackCount: 2, description: "" };
    const sp = Object.assign(new Service("t", true), {
      me: async () => ({ id: "me", displayName: "me", image: null }),
      myPlaylistsAll: async () => [road],
      playlist: async () => road,
      playlistTracks: async () => [A, B],
      savedTracksHead: async () => ({ total: 1, topAddedAt: null }),
      savedTracks: async () => [B],
      savedTracksPage: async () => ({ tracks: [B], total: 1, topAddedAt: null, next: null }),
      removeItems: async () => {},
    });
    const ctx = { targetId: "ct", name: "Cleaned: Road", cleanedId: "cleaned", backupId: null, backup: true, backupName: "Dupes removed from: Road", kept: [A, B], removed: [], began: Date.now() - beganAgo };
    return reconcileClean(sp as never, store, ctx);
  };

  it("Phase 2, 150 s in: the backup's refused add is not sent again, and the backup is unfollowed", async () => {
    const calls = limitedAdds();
    expect(await settle(phase2(150_000))).toMatchObject({ status: 429 });
    expect(calls.map((c) => c.call)).toEqual(["POST /me/playlists", "POST /playlists/new/items", "DELETE /playlists/new/followers"]);
    expect(calls[2].at).toBeLessThan(35_000);
  });

  it("Phase 2, 265 s in: no backup is created that nothing could remove", async () => {
    const calls = limitedAdds();
    expect(await settle(phase2(265_000))).toMatchObject({ name: "DeadlineError" });
    expect(calls).toEqual([]);
  });
});

describe("72760: openDays with rows the payload already lists", () => {
  const row = (name: string, plays: number, durationMs: number | null): PlayRow => ({
    id: name, name, artist: "Artist", uri: "", album: null, albumImage: null, durationMs, plays, lastPlayed: "", firstPlayed: "", source: null,
  });
  const prov = { row: row("Song A", 1, 200_000), at: 0, day: "2026-12-10", basePlays: 1, runMs: 180_000 };
  const old = { day: "2026-12-09", plays: 20, uniqueTracks: 9, durationMs: 5 };

  it("adds their plays, songs and lengths to the card once", () => {
    expect(openDays([old], [prov], [row("song a", 1, 200_000), row("Song P", 2, null)])).toEqual([
      { day: "2026-12-10", plays: 4, uniqueTracks: 2, durationMs: 380_000 },
      old,
    ]);
  });
  it("a strip that already has the day is left alone", () => {
    const today = { ...old, day: "2026-12-10" };
    expect(openDays([today, old], [prov], [row("Song A", 1, 1)])).toEqual([today, old]);
  });
});
