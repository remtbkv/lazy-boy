// The worker's TickDeps (lane 71797): the same runTick the route runs (src/lib/sync/tick.ts), the
// same stores (tick-deps.ts storeForClaimed), the app database's queue wrapped by handoff.ts's
// workerQueue, and the lease client in place of token-core. It calls as the `zenbook` caller, so
// each tick reads the owner alarm first.
import { currentMode } from "@/lib/budget/mode";
import { signupsMode } from "@/lib/identity";
import { workerQueue, type NetWatch } from "@/lib/sync/handoff";
import { appQueue, PHASE3_TICK, type TickDeps, type TickQueue } from "@/lib/sync/tick";
import { storeForClaimed } from "@/lib/sync/tick-deps";

export type WorkerDepsOptions = {
  tokenFor: TickDeps["tokenFor"];
  net: NetWatch;
  after: TickDeps["after"];
  /** Tests and the dry run hand in their own; production passes nothing. */
  queue?: TickQueue;
  storeFor?: TickDeps["storeFor"];
  budgetMode?: TickDeps["budgetMode"];
  now?: () => number;
};

export function workerTickDeps(o: WorkerDepsOptions): TickDeps {
  return {
    now: o.now ?? Date.now,
    caller: () => "zenbook",
    queue: workerQueue(o.queue ?? appQueue, o.net),
    storeFor: o.storeFor ?? storeForClaimed,
    tokenFor: o.tokenFor,
    after: o.after,
    // Unreachable: workerQueue's claim reports the chores as done (handoff.ts). If it ever ran,
    // throwing keeps the daily stamp unwritten.
    dailyChores: async () => {
      throw new Error("the daily chores run on Vercel");
    },
    budgetMode: o.budgetMode ?? currentMode,
    config: { ...PHASE3_TICK, signups: signupsMode() },
  };
}
