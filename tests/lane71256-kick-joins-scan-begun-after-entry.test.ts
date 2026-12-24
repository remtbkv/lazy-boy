// Lane 71256 (hand mutant P1): src/lib/playlists-sync.ts:76-79 "A scan that was live when this
// call began, or began after it, and has since finished done stamped the store this call read as
// stale: answer it rather than scan again", code :79
// `if (t && t.status === "done" && (running !== atEntry || liveAtEntry)) {`. lane71019-1 holds only
// the first half (the scan was live at entry); `(liveAtEntry)` alone passes it and every file that
// imports the module. Case 1 is the second half: kick B enters with no scan, parks on the mode
// read, kick A starts a scan that finishes and stamps the store, B resumes. Case 2 is the control
// from the same comment: "a task finished before entry is not joined".
//
// Same harness as tests/lane71019-1-kick-straddles-scan-end.test.ts: every collaborator is a vi.mock
// (token reads, store, Spotify client, syncLibrary); the registry and budget/mode.ts are real.
// Finding 71256-3, landed by lane 71318.
import { describe, expect, it, vi } from "vitest";

const st = vi.hoisted(() => ({
  syncedAt: null as number | null,
  stamp: true,
  scans: 0,
  parkNext: false,
  open: null as null | (() => void),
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
  getBudgetMode: async () => {
    if (st.parkNext) {
      st.parkNext = false;
      await new Promise<void>((r) => (st.open = r));
    }
    return "normal";
  },
}));
vi.mock("@/lib/spotify", () => ({ spotifyClient: () => ({}) }));
// Lane 72726: the kick's claim on the cron's rescan slot (lane 71750 row 7) is not this case's subject.
vi.mock("@/lib/app-db", async (orig) => ({ ...(await orig<typeof import("@/lib/app-db")>()), claimKickRescan: async () => true }));
vi.mock("@/lib/sync/library", () => {
  const m = {
    LIBRARY_SCAN_PACE_MS: 500,
    syncLibrary: async () => {
      st.scans++;
      if (st.stamp) st.syncedAt = Date.now(); // sync/library.ts, the stamp at the end of a scan
    },
    // Lane 72726: the kick takes the scan lease and scans under it (lane 71812, 71740 A6), as in
    // tests/lane71019-1-kick-straddles-scan-end.test.ts.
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

describe("71256 P1: a kick joins a scan that began after it and finished done", () => {
  it("B enters with no scan, A's scan starts and stamps while B waits: still one scan", async () => {
    const user = { uid: "u71256a" as Uid, admin: false };
    st.syncedAt = Date.now() - 3 * H;
    st.stamp = true;
    st.scans = 0;

    st.parkNext = true;
    const b = startLibrarySync(user); // reads the stale stamp, parks on the mode read
    await flush();
    expect(st.open).not.toBeNull();

    const a = await startLibrarySync(user);
    expect(a.taskId).toBeDefined();
    await taskDone(a.taskId!);
    expect(st.scans).toBe(1);
    expect(Date.now() - st.syncedAt!).toBeLessThan(2 * H);

    st.open!();
    const rb = await b;
    if (rb.taskId) await taskDone(rb.taskId);
    expect(st.scans).toBe(1);
    expect(rb.taskId).toBe(a.taskId);
  });

  it("control: a scan that finished before the kick began is not joined; the stale store is scanned", async () => {
    const user = { uid: "u71256b" as Uid, admin: false };
    st.syncedAt = Date.now() - 3 * H;
    st.stamp = false; // the earlier scan left the store stale (as lane70161's stub does)
    st.scans = 0;

    const a = await startLibrarySync(user);
    await taskDone(a.taskId!);
    expect(st.scans).toBe(1);

    const b = await startLibrarySync(user);
    if (b.taskId) await taskDone(b.taskId);
    expect(st.scans).toBe(2);
    expect(b.taskId).toBeDefined();
    expect(b.taskId).not.toBe(a.taskId);
  });
});
