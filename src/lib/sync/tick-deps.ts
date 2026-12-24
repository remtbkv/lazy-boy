import "server-only";
import { afterResponse } from "@/lib/after-response";
import { tokenForTick } from "@/lib/auth";
import { meteredAfter, meterTickCounts } from "@/lib/budget/request-meter";
import { currentMode } from "@/lib/budget/mode";
import { cronCaller } from "@/lib/cron-auth";
import { stampFriendsLinking } from "@/lib/app-db";
import { forUserAt, type UserStore } from "@/lib/db";
import { friendsLinkingOn, ownerUid, signupsMode } from "@/lib/identity";
import { recordRecentPlays } from "@/lib/sync/history";
import { LIBRARY_SCAN_PACE_MS, leasedSyncLibrary, takeScanLease } from "@/lib/sync/library";
import type { StepStore } from "@/lib/sync/step";
import { standbyQueue } from "@/lib/sync/handoff";
import { deliverHeld } from "@/lib/friends/deliver";
import { appQueue, PHASE3_TICK, type TickDeps } from "@/lib/sync/tick";
import { rollbackOn } from "@/lib/token-move";
import { tokensFromBlob } from "@/lib/token-store-app";

// The tick's production wiring (multi-user PLAN §7.2): /api/cron/sync and /api/sync run
// sync/tick.ts with these, the tests with their own (tests/isolation/tick-harness.ts).

/** Phase 1's UserStore as the step's store: the probe in the user's `meta`, a harvest recorded
 *  as the single-user sync recorded it, the rescan as syncLibrary with the tick's deadline and
 *  the Spotify id from the user's row, so it makes no `/me` call (§7.7), under the user's scan
 *  lease, so it never runs beside the client's kick (71740 A6). */
export function stepStoreOf(store: UserStore, spotifyId: string): StepStore {
  return {
    readProbe: () => store.readProbe(),
    writeProbe: (p) => store.writeProbe(p),
    recordHarvest: async (plays, sp) => {
      const added = await recordRecentPlays(sp, store, plays);
      // The read ledger's attribution for the store's dominant traffic, as the single-user tick
      // recorded it: which of the two costs a harvest paid depends on whether it landed a play.
      // In after(): a `void` telemetry write is not sent before the handler returns (b07bd6fc).
      afterResponse(() => store.ledgerSyncCall(added > 0 ? "sync_tick_landed" : "sync_tick_steady", added));
      return { added };
    },
    rescanLibrary: async (sp, deadline) =>
      leasedSyncLibrary(sp, store, await takeScanLease(store), undefined, { paceMs: LIBRARY_SCAN_PACE_MS, deadline, meId: spotifyId }),
  };
}

/** The live dependencies. A claimed user's store is opened at the db_name the claim read from
 *  their users row, the same row that leased them; the open's owner check stands behind it. */
export function liveTickDeps(dailyChores: TickDeps["dailyChores"] = async () => {}): TickDeps {
  return {
    now: Date.now,
    caller: cronCaller,
    // The Zenbook's tick worker's standby (sync/handoff.ts): while it serves, this route claims
    // only users it left overdue, and stamps nothing but each pinger's stamp and FRIENDS_LINKING,
    // which the worker's claim reads (docs/FRIENDS.md §10); under SIGNUPS=owner it stamps off.
    queue: standbyQueue(appQueue, (now) => stampFriendsLinking(friendsLinkingOn(), now)),
    storeFor: (u) => stepStoreOf(forUserAt(u.uid, u.dbName), u.spotifyId),
    tokenFor: tokenForTick,
    // Not for the admin under LB_TOKEN_ROLLBACK=1: his first token read in a process writes his
    // plaintext row back (token-move.ts), and only the store's read does that.
    tokenFromClaim: async (uid, blob, expiresAt) => (rollbackOn() && uid === ownerUid() ? null : tokensFromBlob(uid, blob, expiresAt)),
    // meteredAfter hands the tick to after() as a callback, not the promise, so the queue stays
    // open while it runs and each afterResponse() the tick makes after the reply joins it (lane
    // 71726); the work's CPU lands in the route's (after) row (lane 71734 R0).
    after: meteredAfter,
    countTick: meterTickCounts,
    dailyChores,
    budgetMode: currentMode,
    deliverHeld,
    config: { ...PHASE3_TICK, signups: signupsMode(), friendsLinking: friendsLinkingOn() },
  };
}

/** A claimed user's store, as liveTickDeps opens it: the Zenbook's tick worker's lookup
 *  (ops/zenbook-tick/deps.ts), so the worker opens stores by the same rule from the same code. */
export const storeForClaimed: TickDeps["storeFor"] = (u) => stepStoreOf(forUserAt(u.uid, u.dbName), u.spotifyId);
