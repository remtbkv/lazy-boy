// Lane 70286, finding 70161-5 (ported from lane 70161's lane70161-playlists-sync-pins.test.ts):
// hand mutants over src/lib/playlists-sync.ts (startLibrarySync, the client kick's library scan)
// that the suite let through, since only lane70183 imports the module and it pins the freeze gate
// alone. Each case is red on one mutant: the unauthorized throw dropped, the cooldown read without
// its await (a scan kicked into a live 429 penalty), the 2-hour gate as 3 h, the join of a running
// scan dropped (a second full scan per page visit), SYNC_PACE_MS as 0, and the token getter's
// null check dropped (the task ends on a TypeError instead of the log-out message). The control
// (a library an hour old answers fresh) stays green on all six.
//
// Same harness as tests/lane70183-library-sync-freeze.test.ts: the real store (the throwaway
// SQLite file) and the real budget mode key; the token reads, the Spotify client and syncLibrary
// are stubbed and record their calls. No store, no Spotify.
import { beforeEach, describe, expect, it, vi } from "vitest";

const spy = vi.hoisted(() => ({
  librarySyncs: 0,
  token: "tok" as string | null,
  valid: "tok" as string | null,
  opts: [] as unknown[],
  getter: null as null | (() => Promise<string>),
  release: null as null | (() => void),
  hold: false,
}));
vi.mock("@/lib/auth", () => ({
  spotifyAccessTokenFor: async () => (spy.token ? { uid: process.env.OWNER_UID, accessToken: spy.token } : undefined),
  getValidAccessTokenFor: async () => spy.valid,
}));
vi.mock("@/lib/spotify", () => ({
  spotifyClient: (_uid: string, getter: () => Promise<string>) => {
    spy.getter = getter;
    return {};
  },
}));
vi.mock("@/lib/sync/library", () => {
  const m = {
    LIBRARY_SCAN_PACE_MS: 500, // lane 71750 row 7: both scans pace every call 500 ms apart
    syncLibrary: async (_sp: unknown, _store: unknown, _onProgress: unknown, opts: unknown) => {
      spy.librarySyncs++;
      spy.opts.push(opts);
      if (spy.hold) await new Promise<void>((r) => (spy.release = r));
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

import { createClient } from "@libsql/client";
import { appDatabaseUrl, extendCooldown } from "@/lib/app-db";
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

const kickRaw = () => startLibrarySync({ uid: ownerUid(), admin: true });
async function kick() {
  const r = await kickRaw();
  if (r.taskId) await taskDone(r.taskId);
  return r;
}

describe("70161-5: startLibrarySync's token, cooldown, freshness, join and pace", () => {
  beforeEach(async () => {
    await resetStore();
    await ownerKickReady(ownerUid());
    await setBudgetMode("normal");
    Object.assign(spy, { librarySyncs: 0, token: "tok", valid: "tok", opts: [], getter: null, release: null, hold: false });
  });

  it("no Spotify token: the kick throws unauthorized and scans nothing", async () => {
    spy.token = null;
    await expect(kickRaw()).rejects.toThrow("unauthorized");
    expect(spy.librarySyncs).toBe(0);
  });

  // Lane 71710 (converge): production persists a long ban per bucket in the app database, and the
  // scan honors the library bucket's (app_meta cooldown:library).
  it("a persisted Spotify cooldown: the kick answers rate-limited and scans nothing", async () => {
    await extendCooldown("library", Date.now() + 10 * MIN);
    try {
      expect(await kick()).toEqual({ skipped: "rate-limited" });
      expect(spy.librarySyncs).toBe(0);
    } finally {
      const c = createClient({ url: appDatabaseUrl(), intMode: "number" });
      await c.execute("DELETE FROM app_meta WHERE key = 'cooldown:library'");
      c.close();
    }
  });

  it("normal mode, a library 2.5 hours old (past the 2-hour window) is rescanned", async () => {
    await libraryAgeMinutes(150);
    const r = await kick();
    expect(r.taskId).toBeDefined();
    expect(spy.librarySyncs).toBe(1);
  });

  it("a second kick while the first scan runs joins it: one scan, one task id", async () => {
    spy.hold = true;
    const a = await kickRaw();
    const b = await kickRaw();
    expect(a.taskId).toBeDefined();
    expect(b.taskId).toBe(a.taskId);
    expect(spy.librarySyncs).toBe(1);
    spy.release?.();
    await taskDone(a.taskId!);
  });

  // Lane 71750 (71735 row 7): the kick and the cron rescan pace every call 500 ms apart (LIBRARY_SCAN_PACE_MS).
  it("the background scan is paced at 500 ms per fetched playlist", async () => {
    await kick();
    expect(spy.opts).toEqual([{ paceMs: 500 }]);
  });

  it("the scan's token getter throws the log-out message when no valid token is left", async () => {
    await kick();
    spy.valid = null;
    await expect(spy.getter!()).rejects.toThrow("Spotify session expired");
  });

  it("control: normal mode, a library an hour old answers fresh and scans nothing", async () => {
    await libraryAgeMinutes(60);
    expect(await kick()).toEqual({ skipped: "fresh" });
    expect(spy.librarySyncs).toBe(0);
  });
});
