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
vi.mock("@/lib/sync/library", () => ({
  syncLibrary: async (_sp: unknown, _store: unknown, _onProgress: unknown, opts: unknown) => {
    spy.librarySyncs++;
    spy.opts.push(opts);
    if (spy.hold) await new Promise<void>((r) => (spy.release = r));
  },
}));

import { setBudgetMode, setSpotifyCooldownUntil } from "@/lib/db";
import { startLibrarySync } from "@/lib/playlists-sync";
import { taskDone } from "@/lib/tasks/registry";
import { rawClient, resetStore } from "./adversarial/helpers";
import { ownerUid } from "./owner-store";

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
    await setBudgetMode("normal");
    Object.assign(spy, { librarySyncs: 0, token: "tok", valid: "tok", opts: [], getter: null, release: null, hold: false });
  });

  it("no Spotify token: the kick throws unauthorized and scans nothing", async () => {
    spy.token = null;
    await expect(kickRaw()).rejects.toThrow("unauthorized");
    expect(spy.librarySyncs).toBe(0);
  });

  it("a persisted Spotify cooldown: the kick answers rate-limited and scans nothing", async () => {
    await setSpotifyCooldownUntil(Date.now() + 10 * MIN);
    try {
      expect(await kick()).toEqual({ skipped: "rate-limited" });
      expect(spy.librarySyncs).toBe(0);
    } finally {
      const c = await rawClient();
      await c.execute("DELETE FROM meta WHERE key = 'spotify_cooldown_until'");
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

  it("the background scan is paced at 150 ms per fetched playlist", async () => {
    await kick();
    expect(spy.opts).toEqual([{ paceMs: 150 }]);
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
