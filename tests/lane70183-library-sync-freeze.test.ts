// Lane 70183, finding 70145-1 (ported from lane 70145's lane70145-library-sync-freeze.test.ts).
// docs/multi-user/CAPACITY.md §6: freeze "keeps capture and pages and drops everything optional",
// and its table's freeze row says "no rescans". The cron tick obeys (cron/sync route.ts
// maybeSyncLibrary: LIBRARY_RESCAN_MS.freeze = null -> "frozen"); the client kick's
// startLibrarySync (src/lib/playlists-sync.ts) read no mode, so in freeze a store over 2 hours old
// was rescanned on every Home or Playlists visit. It now answers "frozen" for a store that has
// synced before; an empty store's first scan still runs (the audit's For Rem item).
//
// Real store (the harness's throwaway SQLite) and the real budget mode key; the token read, the
// Spotify client and syncLibrary are stubbed (syncLibrary counts its calls). No store, no Spotify.
import { beforeEach, describe, expect, it, vi } from "vitest";

const spy = vi.hoisted(() => ({ librarySyncs: 0 }));
vi.mock("@/lib/auth", () => ({
  spotifyAccessTokenFor: async () => ({ uid: process.env.OWNER_UID, accessToken: "tok" }),
  getValidAccessTokenFor: async () => "tok",
}));
vi.mock("@/lib/spotify", () => ({ spotifyClient: () => ({}) }));
vi.mock("@/lib/sync/library", () => {
  const m = {
    LIBRARY_SCAN_PACE_MS: 500, // lane 71750 row 7: both scans pace every call 500 ms apart
    syncLibrary: async () => {
      spy.librarySyncs++;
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

import { setBudgetMode } from "@/lib/db";
import { startLibrarySync } from "@/lib/playlists-sync";
import { taskDone } from "@/lib/tasks/registry";
import { rawClient, resetStore } from "./adversarial/helpers";
import { ownerUid } from "./owner-store";
import { ownerKickReady } from "./kick-claim-owner";

const MIN = 60_000;

async function libraryAgeMinutes(m: number) {
  const c = await rawClient();
  await c.execute({
    sql: "INSERT OR REPLACE INTO meta (key, value) VALUES ('library_synced_at', ?)",
    args: [new Date(Date.now() - m * MIN).toISOString()],
  });
}

async function kick() {
  const r = await startLibrarySync({ uid: ownerUid(), admin: true });
  if (r.taskId) await taskDone(r.taskId);
  return r;
}

describe("70145-1: the client's library-scan kick follows the budget's freeze", () => {
  beforeEach(async () => {
    await resetStore();
    await ownerKickReady(ownerUid());
    spy.librarySyncs = 0;
  });

  it("freeze: a library 3 hours old is not rescanned, the kick answers frozen", async () => {
    await setBudgetMode("freeze");
    await libraryAgeMinutes(180);
    expect(await kick()).toEqual({ skipped: "frozen" });
    expect(spy.librarySyncs).toBe(0);
  });

  it("control: freeze, an empty store still gets its first scan", async () => {
    await setBudgetMode("freeze");
    const r = await kick();
    expect(r.taskId).toBeDefined();
    expect(spy.librarySyncs).toBe(1);
  });

  it("control: normal, a library 3 hours old is rescanned", async () => {
    await setBudgetMode("normal");
    await libraryAgeMinutes(180);
    const r = await kick();
    expect(r.taskId).toBeDefined();
    expect(spy.librarySyncs).toBe(1);
  });

  it("control: economy, a library 3 hours old is rescanned", async () => {
    await setBudgetMode("economy");
    await libraryAgeMinutes(180);
    const r = await kick();
    expect(r.taskId).toBeDefined();
    expect(spy.librarySyncs).toBe(1);
  });

  it("control: freeze, a library 1 hour old is skipped as fresh", async () => {
    await setBudgetMode("freeze");
    await libraryAgeMinutes(60);
    expect(await kick()).toEqual({ skipped: "fresh" });
    expect(spy.librarySyncs).toBe(0);
  });
});
