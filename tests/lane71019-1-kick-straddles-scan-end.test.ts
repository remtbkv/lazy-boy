// Lane 71019, finding 71019-1 (shrunk from the seeded simulation, seed 24301 case 11, in
// lane71019-library-sync-sim.test.ts). src/lib/playlists-sync.ts:23-24: "Overlapping triggers
// ... collapse onto that user's running task instead of each kicking off a fresh scan", and
// :53-54: "A store synced within the client's own 2h staleness window has nothing to scan for."
// Before lane 71080, a kick that read a stale library_synced_at (:56) and was still awaiting
// the mode read (:66) when the user's running scan finished and stamped the store reached the
// join check (:70-82) with that task already done, so it started a second full scan of a store
// synced 0 ms before.
//
// Every collaborator is a vi.mock (token reads, store, Spotify client, syncLibrary); the
// registry and budget/mode.ts are real. No store, no Spotify.
import { describe, expect, it, vi } from "vitest";

const st = vi.hoisted(() => ({
  syncedAt: null as number | null,
  scans: 0,
  release: null as null | (() => void),
  modeCalls: 0,
  openB: null as null | (() => void),
}));

vi.mock("@/lib/auth", () => ({
  spotifyAccessTokenFor: async (uid: string) => ({ uid, accessToken: "tok" }),
  getValidAccessTokenFor: async () => "tok",
}));
vi.mock("@/lib/db", () => ({
  forUser: () => ({
    getLibrarySyncedAt: async () => (st.syncedAt === null ? null : new Date(st.syncedAt).toISOString()),
  }),
  getSpotifyCooldownUntil: async () => 0,
  // The first kick's mode read answers at once; the second kick's waits until the test opens it.
  getBudgetMode: async () => {
    st.modeCalls++;
    if (st.modeCalls === 2) await new Promise<void>((r) => (st.openB = r));
    return "normal";
  },
}));
vi.mock("@/lib/spotify", () => ({ spotifyClient: () => ({}) }));
// Lane 71758: the kick's claim on the cron's rescan slot (lane 71750 row 7) is not this case's subject.
vi.mock("@/lib/app-db", async (orig) => ({ ...(await orig<typeof import("@/lib/app-db")>()), claimKickRescan: async () => true }));
vi.mock("@/lib/sync/library", () => {
  const m = {
    LIBRARY_SCAN_PACE_MS: 500, // lane 71750 row 7: both scans pace every call 500 ms apart
    syncLibrary: async () => {
      st.scans++;
      if (st.scans === 1) await new Promise<void>((r) => (st.release = r));
      st.syncedAt = Date.now(); // sync/library.ts:119, the stamp at the end of a scan
    },
    // Lane 71812 (71740 A6), merged by lane 71758: the kick takes the scan lease and scans under it.
    takeScanLease: async () => ({ renew: async () => true, release: async () => {} }),
    leasedSyncLibrary: async (sp: unknown, store: unknown, _lease: unknown, onProgress: unknown, opts: unknown) => {
      await (m.syncLibrary as (...a: unknown[]) => Promise<void>)(sp, store, onProgress, opts);
      return "done";
    },
  };
  return m;
});

import type { Uid } from "@/lib/identity";
import { startLibrarySync } from "@/lib/playlists-sync";
import { taskDone } from "@/lib/tasks/registry";

const H = 60 * 60_000;
const flush = async () => {
  for (let i = 0; i < 50; i++) await Promise.resolve();
};

describe("71019-1: a kick whose reads straddle the end of the user's scan", () => {
  it("does not start a second scan of the store that scan just stamped", async () => {
    const user = { uid: "u71019" as Uid, admin: false };
    st.syncedAt = Date.now() - 3 * H; // stale: past the 2 h window

    const a = await startLibrarySync(user);
    expect(a.taskId).toBeDefined();
    expect(st.scans).toBe(1);

    // Kick B reads the stale stamp and parks on the mode read (:66).
    const b = startLibrarySync(user);
    await flush();
    expect(st.modeCalls).toBe(2);

    // A's scan ends and stamps the store while B is parked.
    st.release!();
    await taskDone(a.taskId!);
    expect(Date.now() - st.syncedAt!).toBeLessThan(2 * H);

    st.openB!();
    const rb = await b;
    if (rb.taskId) await taskDone(rb.taskId);

    // The promise allows B to answer "fresh" or A's (finished) task; never a second scan.
    expect(st.scans).toBe(1);
    expect(rb.taskId === undefined ? rb.skipped : rb.taskId).toBeOneOf(["fresh", a.taskId]);
  });
});
