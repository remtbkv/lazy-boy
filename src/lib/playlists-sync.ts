// Background full-library sync → persistent SQLite store. Pages read from the store
// (instant, no Spotify call on render); this fills it in the background, paced so it never
// trips Spotify's shared 429 cooldown (which would freeze now-playing/navigation).
//
// It runs as a task (returns a task id immediately, never blocks the request), commits
// each playlist's tracks as it fetches them (checkpoints), and is snapshot-gated — so it
// skips unchanged playlists, is cheap in steady state, and an interrupted run just picks
// up the rest next time. The client polls the task for progress and refreshes periodically
// so newly-cached data appears as it lands.
import "server-only";
import { getValidAccessTokenFor, spotifyAccessTokenFor } from "@/lib/auth";
import { claimKickRescan, getAppMeta } from "@/lib/app-db";
import { currentMode } from "@/lib/budget/mode";
import { forUser } from "@/lib/db";
import { spotifyClient } from "@/lib/spotify";
import { LIBRARY_SCAN_PACE_MS, leasedSyncLibrary, takeScanLease } from "@/lib/sync/library";
import { signupsMode, type Uid } from "@/lib/identity";
import type { Gate } from "@/lib/session-gate";
import { getTaskFor, runTask, type Task } from "@/lib/tasks/registry";

// How long the kick's claim on the user's library holds off the cron's rescan (tick.ts takes the
// same claim, held 10 minutes, RESCAN_RETRY_MS): longer than a paced first scan of a large library.
const KICK_HOLD_MS = 10 * 60_000;

// One sync at a time per user. Overlapping triggers (one per page as you navigate) collapse
// onto that user's running task instead of each kicking off a fresh scan; keyed by uid so one
// user's running scan never stands in for another's (multi-user PLAN.md §6.2 layer 4).
const currentSync = new Map<Uid, string>();

/** The caller gates first (requireRouteUser) and hands over who the scan is for. */
export async function startLibrarySync(user: Gate): Promise<
  { taskId: string; skipped?: undefined } | { skipped: string; taskId?: undefined }
> {
  const { uid } = user;
  // The user's task as this call finds it, before any await: a scan that ends while the reads
  // below wait is still the one this kick joins (finding 71019-1).
  const atEntry = currentSync.get(uid);
  const entryStatus = atEntry ? getTaskFor(atEntry, uid)?.status : undefined;
  const liveAtEntry = entryStatus === "running" || entryStatus === "queued";
  if (!(await spotifyAccessTokenFor(uid))) throw new Error("unauthorized");
  const store = forUser(uid);

  // A live Spotify penalty makes a scan pointless: its first call 429s, and because the
  // library then STAYS stale, every navigation re-kicks another doomed probe (api_log,
  // 2026-08-17: library-scan-bg hitting /me a minute apart into a 36-minute Retry-After —
  // the persisted cooldown was only honored by the history sync, not here). Skip until the
  // window passes; the cron tick and the next client kick retry naturally. The library
  // bucket's own cooldown (client.ts): a recently-played ban does not stop a scan.
  if (Date.now() < (Number(await getAppMeta("cooldown:library")) || 0)) {
    return { skipped: "rate-limited" };
  }

  // Store-freshness gate, server-side: the client kick's staleness check runs against a
  // prop that is `null` for the dock's first render (dock-loader's EMPTY placeholder), so
  // every cold document fired one spurious scan kick regardless of the store's actual
  // state (wave-2 audit, C7). A store synced within the client's own 2h staleness window
  // has nothing to scan for. Skips are ordinary answers, not errors — a 500 here reads as
  // breakage in every console.
  const syncedAt = await store.getLibrarySyncedAt();
  if (syncedAt && Date.now() - Date.parse(syncedAt) < 2 * 60 * 60 * 1000) {
    return { skipped: "fresh" };
  }

  // Freeze drops rescans (docs/multi-user/CAPACITY.md §6), as the cron tick's
  // LIBRARY_RESCAN_MS.freeze = null does; this kick read no mode, so a store the frozen tick
  // let pass 2 h was rescanned on every visit (finding 70145-1). An empty store still gets its
  // first scan: with nothing stored the grid and the library search are empty. Read only here,
  // on a kick about to scan, through the mode's 10-minute memo.
  if (syncedAt && (await currentMode()) === "freeze") {
    return { skipped: "frozen" };
  }

  const running = currentSync.get(uid);
  if (running) {
    const t = getTaskFor(running, uid);
    if (t && (t.status === "running" || t.status === "queued")) {
      return { taskId: running };
    }
    // A scan that was live when this call began, or began after it, and has since finished
    // done stamped the store this call read as stale: answer it rather than scan again.
    // Identity, not time: a task finished before entry is not joined (71019-1).
    if (t && t.status === "done" && (running !== atEntry || liveAtEntry)) {
      return { taskId: running };
    }
  }

  // The cron's rescan and this kick take the same claim (sync_state.next_rescan_at), so a kick's
  // scan holds the cron's off for KICK_HOLD_MS (lane 71750, 71735 finding 8). A missed claim is not
  // a running scan: every cron rescan, done or cut, sets next_rescan_at 30 or 150 minutes on, and
  // answering "running" then held a stale library off for that long with nothing scanning (lane
  // 71751 B2). The scan lease below is what says whether a scan runs.
  await claimKickRescan({ uid, now: Date.now(), retryAt: Date.now() + KICK_HOLD_MS, signups: signupsMode() });

  // The user's scan lease (PLAN §7.7, 71740 A6): while the cron's rescan, or a kick in another
  // instance, is scanning this user, this kick starts none. The running answer is a skip: the
  // scan that holds it fills the store.
  const lease = await takeScanLease(store);
  if (!lease) return { skipped: "running" };

  // Patient client: a background sync should ride out Spotify's rate-limit cooldowns and
  // finish, not fail fast like an interactive call. Paced like the cron's rescan: every call at
  // least LIBRARY_SCAN_PACE_MS after the last.
  // Token getter, not the session's fixed token — a cold full-library scan can outlive
  // the ~1h access token (GOTCHAS: background tasks get a getter, or they 401 mid-run).
  const sp = spotifyClient(uid, async () => {
    const t = await getValidAccessTokenFor(uid);
    if (!t) throw new Error("Spotify session expired — log out and back in.");
    return t;
  }, true, "library-scan-bg", LIBRARY_SCAN_PACE_MS);
  const task: Task = runTask(
    "library-sync",
    async (onProgress) => {
      await leasedSyncLibrary(sp, store, lease, onProgress, { paceMs: LIBRARY_SCAN_PACE_MS });
    },
    uid,
  );
  currentSync.set(uid, task.id);
  return { taskId: task.id };
}
