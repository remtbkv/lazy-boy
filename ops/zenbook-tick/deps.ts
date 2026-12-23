// The worker's TickDeps (lane 71797): the same runTick the route runs (src/lib/sync/tick.ts), the
// same stores (tick-deps.ts storeForClaimed), the app database's queue wrapped by handoff.ts's
// workerQueue, and the lease client in place of token-core. It calls as the `zenbook` caller, so
// each tick reads the owner alarm first. SIGNUPS is Vercel's, as the lease reply names it (worker.ts
// hands it in), never the Zenbook's own environment (lane 71798, finding 1).
import { currentMode } from "@/lib/budget/mode";
import type { Uid } from "@/lib/identity";
import { workerQueue, type NetWatch } from "@/lib/sync/handoff";
import { deliverHeld } from "@/lib/friends/deliver";
import { appQueue, PHASE3_TICK, type TickDeps, type TickQueue } from "@/lib/sync/tick";
import { storeForClaimed } from "@/lib/sync/tick-deps";

export type WorkerDepsOptions = {
  tokenFor: TickDeps["tokenFor"];
  /** Drop a user's held access token (LeaseClient.drop) when their claimed row has no token blob. */
  dropToken?: (uid: Uid) => void;
  net: NetWatch;
  after: TickDeps["after"];
  /** Vercel's SIGNUPS from the lease reply (LeaseClient.signups). */
  signups: "owner" | "invite";
  /** Vercel's FRIENDS_LINKING from the lease reply (LeaseClient.friendsLinking): held songs are
   *  delivered only when true (docs/FRIENDS.md §10). */
  friendsLinking?: boolean;
  /** Tests and the dry run hand in their own; production passes nothing. */
  queue?: TickQueue;
  storeFor?: TickDeps["storeFor"];
  budgetMode?: TickDeps["budgetMode"];
  now?: () => number;
  /** Friends' held songs (friends/deliver.ts). Production: the app database's; a caller that hands
   *  in its own queue gets none unless it passes one (the dry run touches no app database). */
  deliverHeld?: TickDeps["deliverHeld"];
};

export function workerTickDeps(o: WorkerDepsOptions): TickDeps {
  // Lane 71727 row 4: Log out and Disconnect delete the user's token row and may leave them
  // claimable, and the lease client would hand their step the access token it holds until its last
  // minute (about an hour of recording after "Log out ... stops recording your listening"). The
  // claim reads each user's blob (app-db CLAIMED_COLS, LEFT JOIN user_tokens): a claimed row with
  // none gets no token (the step's no-token, as on Vercel) and the held token goes.
  const noTokenRow = new Set<Uid>();
  const q = workerQueue(o.queue ?? appQueue, o.net);
  const queue: TickQueue = {
    ...q,
    claimDueUsers: async (a) => {
      const claim = await q.claimDueUsers(a);
      for (const u of claim.users) {
        if (u.blob === null) noTokenRow.add(u.uid);
        else noTokenRow.delete(u.uid);
      }
      return claim;
    },
  };
  return {
    now: o.now ?? Date.now,
    caller: () => "zenbook",
    queue,
    storeFor: o.storeFor ?? storeForClaimed,
    tokenFor: async (uid) => {
      if (noTokenRow.has(uid)) {
        o.dropToken?.(uid);
        return null;
      }
      return o.tokenFor(uid);
    },
    after: o.after,
    // Unreachable: workerQueue's claim reports the chores as done (handoff.ts). If it ever ran,
    // throwing keeps the daily stamp unwritten.
    dailyChores: async () => {
      throw new Error("the daily chores run on Vercel");
    },
    budgetMode: o.budgetMode ?? currentMode,
    deliverHeld: o.deliverHeld ?? (o.queue ? undefined : deliverHeld),
    config: { ...PHASE3_TICK, signups: o.signups, friendsLinking: o.friendsLinking === true },
  };
}
