// Lane 71758, lane 71798's finding 1 (Rem, Dec 19, 6:56 AM): the Zenbook tick worker's claim takes SIGNUPS from
// Vercel's lease reply, never from the Zenbook's own tick.env. Probe R1's scenario: Vercel runs SIGNUPS=invite and
// tick.env still says owner. The worker then claimed only Rem, and the friend was served only by the route's standby,
// 3 or more minutes past due (71798's out/review_probes.txt: at 4, 3.35 and 3.35 minutes). Known answers: the worker
// serves the friend within 5 minutes of due, every time; a lease that names no SIGNUPS runs no tick; a lease that says
// owner keeps the friend out of the worker's claim even when tick.env says invite.
//
// Built as main.ts builds the worker (a TickWorker over a LeaseClient, its deps from workerTickDeps), the lease
// answered by dry-run.ts's fakeLease, on lane 71797's takeover harness and fake clock.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getAppMeta } from "@/lib/app-db";
import { cronCaller } from "@/lib/cron-auth";
import { mintUid, type Uid } from "@/lib/identity";
import { PHASE3_TICK, runTick, type TickDeps } from "@/lib/sync/tick";
import { liveTickDeps } from "@/lib/sync/tick-deps";
import { workerTickDeps } from "../ops/zenbook-tick/deps";
import { fakeLease } from "../ops/zenbook-tick/dry-run";
import { LeaseClient } from "../ops/zenbook-tick/lease-client";
import { WorkerNet } from "../ops/zenbook-tick/net-watch";
import { TickWorker } from "../ops/zenbook-tick/worker";
import { freshAppDb, seedUser } from "./isolation/harness";
import { EXT, memoryStepStore, stubCronSecrets, tickSpotify, tokenSource, type Script } from "./isolation/tick-harness";

const A: Uid = mintUid("aaaaaaaaaaaa"); // Rem, the admin
const B: Uid = mintUid("bbbbbbbbbbbb"); // a friend
const T0 = Date.UTC(2026, 11, 19, 8, 0);
const MIN = 60_000;

let db: ReturnType<typeof freshAppDb>;
const q = async (sql: string, args: Record<string, string | number | null> = {}) => (await db.raw().execute({ sql, args })).rows;
const healthy = (uid: string): Script => ({ player: { trackId: `${uid}-now`, isPlaying: true, progressMs: 5_000 }, recent: [] });

let clock = T0;
let served: { uid: string; at: number; by: "worker" | "route"; dueAt: number }[];
let by: "worker" | "route" = "worker";
const stores = () => ({ [A]: memoryStepStore(A), [B]: memoryStepStore(B) });

function recordingStoreFor(s: ReturnType<typeof stores>): TickDeps["storeFor"] {
  return (u) => {
    const store = s[u.uid].store;
    return {
      ...store,
      readProbe: () => {
        served.push({ uid: u.uid, at: clock, by, dueAt: u.nextProbeAt });
        return store.readProbe();
      },
    };
  };
}

/** The worker as main.ts wires it, its lease naming `leaseSignups` as Vercel's. */
function worker(s: ReturnType<typeof stores>, leaseSignups: "owner" | "invite" | null) {
  const lease = new LeaseClient({
    url: "https://v.example/api/cron/lease",
    secret: "s".repeat(32),
    fetch: fakeLease(() => clock, { signups: leaseSignups }).fetch,
    now: () => clock,
  });
  const net = new WorkerNet(() => lease.lastFailAt);
  return new TickWorker({
    lease,
    net,
    probeSpotify: async () => true,
    log: () => {},
    deps: (after, signups) =>
      workerTickDeps({ tokenFor: tokenSource({}), net, after, signups, storeFor: recordingStoreFor(s), budgetMode: async () => "normal", now: () => clock }),
  });
}

/** Vercel's route, under Vercel's SIGNUPS=invite, on cron-job.org's odd minutes. */
async function routeTick(s: ReturnType<typeof stores>) {
  by = "route";
  const afters: Promise<unknown>[] = [];
  const deps: TickDeps = {
    ...liveTickDeps(),
    now: () => clock,
    caller: cronCaller,
    storeFor: recordingStoreFor(s),
    tokenFor: tokenSource({}),
    after: (w) => void afters.push(w),
    budgetMode: async () => "normal",
    config: { ...PHASE3_TICK, signups: "invite" },
  };
  await runTick(deps, EXT);
  for (let i = 0; i < afters.length; i++) await afters[i];
}

/** 20 minutes: the worker each minute, the route on the odd ones. */
async function twentyMinutes(s: ReturnType<typeof stores>, w: TickWorker) {
  for (clock = T0; clock <= T0 + 20 * MIN; clock += 30_000) {
    const m = (clock - T0) / MIN;
    if (Number.isInteger(m)) {
      by = "worker";
      await w.once();
    }
    if (Number.isInteger(m) && m % 2 === 1) await routeTick(s);
  }
}

beforeEach(async () => {
  db = freshAppDb();
  await getAppMeta("schema_version");
  await seedUser(db.raw(), { uid: A, status: "active", admin: true });
  await seedUser(db.raw(), { uid: B, status: "active" });
  for (const u of [A, B]) await q("INSERT INTO user_tokens (uid, blob, expires_at, granted_at) VALUES (:u, 'v1.x', 0, 0)", { u });
  vi.stubGlobal("fetch", tickSpotify({ [`at-${A}`]: healthy(A), [`at-${B}`]: healthy(B) }).fetch);
  stubCronSecrets();
  clock = T0;
  served = [];
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  db.close();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("71798-1: the worker's claim runs under the lease's SIGNUPS, not tick.env's", () => {
  it("Vercel says invite, tick.env says owner: the worker serves the friend within 5 minutes of due", { timeout: 120_000 }, async () => {
    vi.stubEnv("SIGNUPS", "owner"); // the Zenbook's tick.env as tick.env.example shipped it
    const s = stores();
    await twentyMinutes(s, worker(s, "invite"));
    const friend = served.filter((x) => x.uid === B);
    const late = friend.map((x) => (x.at - x.dueAt) / MIN);
    console.log(`[71798-1] friend ${friend.length} serves, by ${[...new Set(friend.map((x) => x.by))].join("+")}, minutes past due ${late.join(",")}`);
    expect(friend.length).toBeGreaterThan(0);
    expect(friend.every((x) => x.by === "worker")).toBe(true);
    expect(friend[0].at - T0).toBeLessThan(5 * MIN);
    expect(Math.max(...late)).toBeLessThan(5);
  });

  it("a lease that names no SIGNUPS (an older deployment): no tick, nobody claimed", async () => {
    vi.stubEnv("SIGNUPS", "invite");
    const s = stores();
    by = "worker";
    expect(await worker(s, null).once()).toEqual({ ran: false, reason: "signups" });
    expect(served).toEqual([]);
  });

  it("control: Vercel says owner, tick.env says invite: the worker claims Rem alone", { timeout: 120_000 }, async () => {
    vi.stubEnv("SIGNUPS", "invite");
    const s = stores();
    await twentyMinutes(s, worker(s, "owner"));
    const byWorker = served.filter((x) => x.by === "worker");
    console.log(`[71798-1 control] worker serves ${byWorker.map((x) => (x.uid === A ? "A" : "B")).join("")}`);
    expect(byWorker.length).toBeGreaterThan(0);
    expect(byWorker.every((x) => x.uid === A)).toBe(true);
  });
});
