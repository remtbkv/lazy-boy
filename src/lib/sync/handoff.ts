// The tick's handoff between the Zenbook's worker and Vercel's route (design c, lane 71781 §4c;
// lane 71797). The worker (ops/zenbook-tick) runs runTick once a minute with its own deps; the
// route, /api/cron/sync, stays as its standby. Both run the same tick.ts: the difference lives in
// the queue each hands it, below, so the tick's code has one copy.
//
//   - The worker stamps `worker_at` (app_meta) after each claim that answered: proof that it
//     reaches the store. It leaves the daily chores and the invalid_grant confirmation to Vercel:
//     the chores need TURSO_PLATFORM_TOKEN and the telemetry readers, the confirmation a refresh
//     token, and the Zenbook holds neither.
//   - The route reads `worker_at` before its stamp. While the worker lives (its stamp under
//     WORKER_SILENT_MS old) the route writes no stamp, so a standby ping never makes the worker's
//     next tick "recent", and claims only users due STANDBY_OVERDUE_MS ago or more, the ones the
//     worker failed to serve. Once the worker is silent past WORKER_SILENT_MS the route is the
//     tick again and serves everyone due. With cron-job.org pinging every 2 minutes, no user waits
//     more than 5 minutes past their due time while the worker is down
//     (tests/lane71797-takeover.test.ts; the standby's rules, tests/lane71797-standby-handoff.test.ts).
import { FRIENDS_LINKING_AHEAD_MS, FRIENDS_LINKING_FRESH_MS, type Claim, type ClaimedUser, type Release } from "@/lib/app-db";
import type { TickQueue } from "@/lib/sync/tick";

export const WORKER_AT = "worker_at";
/** The worker counts as alive while its last claim that answered is younger than this. */
export const WORKER_SILENT_MS = 5 * 60_000;
/** While the worker lives, the route's standby claims only users due at least this long ago. */
export const STANDBY_OVERDUE_MS = 3 * 60_000;
/** A stamp this far ahead of the route's clock is not believed (a worker clock gone wrong). */
export const WORKER_AHEAD_MS = 30_000;

/** The worker delivers held songs only while Vercel's route stamped FRIENDS_LINKING on
 *  (app-db stampFriendsLinking) within FRIENDS_LINKING_FRESH_MS (app-db, where the daily sweep's
 *  expiry reads the same rule, lane 72730); an older lease reply without the field read as off too. */
export { FRIENDS_LINKING_FRESH_MS };

/** Whether the claim's `friendsLinkingAt` says FRIENDS_LINKING is on: a stamp younger than
 *  FRIENDS_LINKING_FRESH_MS and not more than FRIENDS_LINKING_AHEAD_MS in the future (5 minutes since
 *  lane 72730: WORKER_AHEAD_MS's 30 s read a fresh stamp as off on a Zenbook clock 30 s behind).
 *  `off:<ms>`, no stamp, an old one or a claim that names none: off. */
export function friendsLinkingSeen(at: number | null | undefined, now: number): boolean {
  if (at == null || !Number.isFinite(at)) return false;
  const age = now - at;
  return age > -FRIENDS_LINKING_AHEAD_MS && age < FRIENDS_LINKING_FRESH_MS;
}

/** Whether a `worker_at` stamp says the worker is serving: younger than WORKER_SILENT_MS and not
 *  more than WORKER_AHEAD_MS in the future. No stamp, an unreadable one or a far-future one: no. */
export function workerAlive(workerAt: number | null, now: number): boolean {
  if (workerAt === null || !Number.isFinite(workerAt)) return false;
  const age = now - workerAt;
  return age > -WORKER_AHEAD_MS && age < WORKER_SILENT_MS;
}

/** The route's queue (tick-deps.ts liveTickDeps): the standby rule above. One per request, since
 *  the stamp's verdict carries to that tick's claim. A `worker_at` read that fails throws, as a
 *  failed stamp does, and the tick ends with `skipped: store`. Each pinger's own stamp
 *  (`tick_at:zenbook`, `tick_at:ext`, which the health check reads) is written on every call, in
 *  standby too, where it is the only write; one that fails there is logged and the standby goes on.
 *  Lane 71774: this wrapper dropped `pinger`, so the route stamped neither pinger.
 *  `markFriendsLinking` (app-db stampFriendsLinking with Vercel's FRIENDS_LINKING) runs beside the
 *  stamp on every call, in standby too, so the worker's next claim reads the switch as this
 *  deployment has it (docs/FRIENDS.md §10); a failed one is logged and the tick goes on. */
export function standbyQueue(q: TickQueue, markFriendsLinking?: (now: number) => Promise<void>): TickQueue {
  let standby = false;
  return {
    ...q,
    stampTick: async (now, windowMs, pinger) => {
      const marked = markFriendsLinking?.(now).catch((e) => console.error(`[tick] friends_linking: ${String(e)}`));
      try {
        standby = workerAlive(Number(await q.getAppMeta(WORKER_AT)) || null, now);
        if (!standby) return await q.stampTick(now, windowMs, pinger);
        if (pinger) {
          await q.setAppMeta(`tick_at:${pinger}`, String(now)).catch((e) => console.error(`[tick] tick_at:${pinger}: ${String(e)}`));
        }
        return true;
      } finally {
        await marked;
      }
    },
    claimDueUsers: (o) => q.claimDueUsers(standby ? { ...o, overdueMs: STANDBY_OVERDUE_MS } : o),
  };
}

/** What the worker knows of its own network (ops/zenbook-tick/net-watch.ts). */
export type NetWatch = {
  /** A Spotify call failed at the network (no answer, DNS, a timeout) at or after `at`. */
  failedSince(at: number): boolean;
};

/** The step codes a failure of the Zenbook's own network produces: step.ts spotifyFailure's for a
 *  Spotify call with no answer, the step's deadline, and token-error for a lease that got none. */
const NETWORK_CODES = new Set(["spotify-error", "timeout", "token-error"]);

/** The worker's queue (ops/zenbook-tick/deps.ts). Its claim stamps `worker_at` and hides the two
 *  jobs that stay on Vercel: `confirmUid` is dropped, and `dailyAt` reads as the claim's own time,
 *  so tick.ts's maybeDaily finds nothing due. 71781 §4c rule 2: a step that failed while the
 *  worker's own network was failing releases its user unmoved (state, due time and failures as
 *  claimed), never into backoff, so the standby sees them due within minutes, where a backoff of up
 *  to 60 minutes would hide them. A failure with the network fine backs off as on Vercel. */
export function workerQueue(q: TickQueue, net: NetWatch, clock: () => number = Date.now): TickQueue {
  const claimed = new Map<string, ClaimedUser>();
  let since = 0;
  return {
    ...q,
    claimDueUsers: async (o) => {
      since = clock();
      const claim: Claim = await q.claimDueUsers(o);
      await q.setAppMeta(WORKER_AT, String(o.now)).catch((e) => console.error(`[worker] worker_at: ${String(e)}`));
      for (const u of claim.users) claimed.set(u.uid, u);
      return { ...claim, dailyAt: o.now, confirmUid: null };
    },
    releaseLease: (uid, tick, at, w: Release) => {
      const u = claimed.get(uid);
      if (u && w.state === "backoff" && NETWORK_CODES.has(w.lastError ?? "") && net.failedSince(since)) {
        const state = (u.state === "active" || u.state === "idle" ? u.state : "backoff") as Release["state"];
        return q.releaseLease(uid, tick, at, { ...w, state, nextProbeAt: u.nextProbeAt, failures: u.failures });
      }
      return q.releaseLease(uid, tick, at, w);
    },
  };
}
