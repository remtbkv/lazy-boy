// Lane 71797, design c units 2 and 3 (lane 71781 §4c, §6): the worker's tick and the route's
// standby together on a fake clock, over the real app database. Known answers:
//   - 71781's gate: the worker serves alone for 6 minutes (the route, pinged by cron-job.org on
//     odd minutes, serves nobody), then stops; for the next 16 minutes the route alone serves, no
//     user waits 5 minutes or more past their due time, and once the worker has been silent 5
//     minutes each user is served at the 2-minute cadence again.
//   - the worker's queue stamps worker_at at the claim's time, and never runs the daily chores or
//     the invalid_grant confirmation (they need Vercel's credentials).
//   - 71781 §4c rule 2: a step that failed on the worker's own network releases its user unmoved;
//     one Spotify answered with a 503 backs off as on Vercel.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getAppMeta } from "@/lib/app-db";
import { cronCaller } from "@/lib/cron-auth";
import { mintUid, type Uid } from "@/lib/identity";
import { PHASE3_TICK, runTick, type TickDeps } from "@/lib/sync/tick";
import { liveTickDeps } from "@/lib/sync/tick-deps";
import { workerTickDeps } from "../ops/zenbook-tick/deps";
import { WorkerNet } from "../ops/zenbook-tick/net-watch";
import { freshAppDb, seedUser } from "./isolation/harness";
import { EXT, memoryStepStore, stubCronSecrets, tickSpotify, tokenSource, type Script } from "./isolation/tick-harness";

const A: Uid = mintUid("aaaaaaaaaaaa");
const B: Uid = mintUid("bbbbbbbbbbbb");
const C: Uid = mintUid("cccccccccccc");
const T0 = Date.UTC(2026, 11, 19, 8, 0);
const MIN = 60_000;

let db: ReturnType<typeof freshAppDb>;
const q = async (sql: string, args: Record<string, string | number | null> = {}) => (await db.raw().execute({ sql, args })).rows;
const healthy = (uid: string): Script => ({ player: { trackId: `${uid}-now`, isPlaying: true, progressMs: 5_000 }, recent: [] });

let clock = T0;
let served: { uid: string; at: number; by: "worker" | "route"; dueAt: number }[];
let by: "worker" | "route" = "worker";
const stores = () => ({ [A]: memoryStepStore(A), [B]: memoryStepStore(B), [C]: memoryStepStore(C) });

/** Each step reads its user's probe first: record who served whom, when, and how late. */
async function recordingStoreFor(s: ReturnType<typeof stores>): Promise<TickDeps["storeFor"]> {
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

async function workerTick(s: ReturnType<typeof stores>, net = new WorkerNet()) {
  by = "worker";
  const later: Promise<unknown>[] = [];
  const deps = workerTickDeps({ tokenFor: tokenSource({}), net, signups: "invite", after: (w) => void later.push(w), storeFor: await recordingStoreFor(s), budgetMode: async () => "normal", now: () => clock });
  const r = await runTick({ ...deps, config: { ...deps.config, signups: "invite" } }, null);
  await Promise.allSettled(later);
  return r;
}

async function routeTick(s: ReturnType<typeof stores>) {
  by = "route";
  const afters: Promise<unknown>[] = [];
  const deps: TickDeps = {
    ...liveTickDeps(),
    now: () => clock,
    caller: cronCaller,
    storeFor: await recordingStoreFor(s),
    tokenFor: tokenSource({}),
    after: (w) => void afters.push(w),
    budgetMode: async () => "normal",
    config: { ...PHASE3_TICK, signups: "invite" },
  };
  await runTick(deps, EXT);
  for (let i = 0; i < afters.length; i++) await afters[i];
}

beforeEach(async () => {
  db = freshAppDb();
  await getAppMeta("schema_version");
  await seedUser(db.raw(), { uid: A, status: "active", admin: true });
  for (const u of [B, C]) await seedUser(db.raw(), { uid: u, status: "active" });
  for (const u of [A, B, C]) await q("INSERT INTO user_tokens (uid, blob, expires_at, granted_at) VALUES (:u, 'v1.x', 0, 0)", { u });
  vi.stubGlobal("fetch", tickSpotify({ [`at-${A}`]: healthy(A), [`at-${B}`]: healthy(B), [`at-${C}`]: healthy(C) }).fetch);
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

describe("71781's gate: the worker stops, the standby takes over", () => {
  it("the worker serves alone; stopped, no user waits 5 minutes past due, and the 2-minute cadence returns", { timeout: 120_000 }, async () => {
    const s = stores();
    const STOP = T0 + 6 * MIN;
    const END = STOP + 16 * MIN;
    // A 30-second grid: the worker at each whole minute until STOP, cron-job.org at each odd minute.
    for (clock = T0; clock <= END; clock += 30_000) {
      const m = (clock - T0) / MIN;
      if (Number.isInteger(m) && clock < STOP) await workerTick(s);
      if (Number.isInteger(m) && m % 2 === 1) await routeTick(s);
    }
    const before = served.filter((x) => x.at < STOP);
    const after = served.filter((x) => x.at >= STOP);
    expect(before.length).toBeGreaterThan(0);
    expect(before.every((x) => x.by === "worker")).toBe(true);
    expect(after.every((x) => x.by === "route")).toBe(true);
    for (const uid of [A, B, C]) {
      const mine = after.filter((x) => x.uid === uid);
      expect(mine.length, `${uid} served after the stop`).toBeGreaterThan(0);
      // Never 5 minutes or more past their due time.
      for (const x of mine) expect(x.at - x.dueAt, `${uid} at +${(x.at - STOP) / MIN} min`).toBeLessThan(5 * MIN);
      // Once the worker has been silent 5 minutes, served at each ping that finds them due.
      const late = mine.filter((x) => x.at >= STOP + 6 * MIN).map((x) => x.at);
      for (let i = 1; i < late.length; i++) expect(late[i] - late[i - 1]).toBeLessThanOrEqual(4 * MIN);
      expect(late.length).toBeGreaterThanOrEqual(3);
    }
    expect(await getAppMeta("worker_at")).toBe(String(STOP - MIN));
  });
});

describe("the worker's queue", () => {
  it("stamps worker_at at the claim's time and runs neither the daily chores nor the grant confirmation", async () => {
    const s = stores();
    // A reconnecting user whose confirming refresh is due, and no daily_at at all.
    await q("UPDATE users SET status = 'needs_reconnect', status_at = 0 WHERE uid = :u", { u: C });
    await q("INSERT INTO sync_state (uid, state, next_probe_at, last_error) VALUES (:u, 'idle', :n, 'invalid_grant')", { u: C, n: T0 });
    const tokenFor = vi.fn(tokenSource({}));
    by = "worker";
    const later: Promise<unknown>[] = [];
    const deps = workerTickDeps({ tokenFor, net: new WorkerNet(), signups: "invite", after: (w) => void later.push(w), storeFor: await recordingStoreFor(s), budgetMode: async () => "normal", now: () => clock });
    const chores = vi.fn(async () => {});
    const r = await runTick({ ...deps, dailyChores: chores, config: { ...deps.config, signups: "invite" } }, null);
    await Promise.allSettled(later);
    expect(r.status).toBe(200);
    expect(await getAppMeta("worker_at")).toBe(String(T0));
    expect(chores).not.toHaveBeenCalled();
    expect(await getAppMeta("lock:daily")).toBeNull();
    expect(tokenFor.mock.calls.map((c) => c[0]).sort()).toEqual([A, B]);
    expect((await q("SELECT status FROM users WHERE uid = :u", { u: C }))[0].status).toBe("needs_reconnect");
  });

  it("rule 2: a network failure releases the user unmoved; a 503 from Spotify backs off", async () => {
    const s = stores();
    await q("INSERT INTO sync_state (uid, state, next_probe_at) VALUES (:a, 'idle', :n), (:b, 'idle', :n), (:c, 'idle', :far)", { a: A, b: B, c: C, n: T0, far: T0 + 60 * MIN });
    const scripted = tickSpotify({ [`at-${A}`]: { player: 503, recent: 503 }, [`at-${B}`]: healthy(B) });
    // A's calls answer 503; B's find no network at all during the first tick.
    let cut = true;
    const inner = async (input: RequestInfo | URL, init?: RequestInit) => {
      const auth = new Headers(init?.headers).get("authorization");
      if (auth === `Bearer at-${B}` && cut) throw new TypeError("fetch failed");
      return scripted.fetch(input, init);
    };
    const net = new WorkerNet();
    vi.stubGlobal("fetch", net.wrap(inner));
    // B alone first: its calls fail at the network, and its release keeps it as claimed.
    await q("UPDATE sync_state SET next_probe_at = :far WHERE uid = :a", { a: A, far: T0 + 60 * MIN });
    await workerTick(s, net);
    cut = false;
    expect(net.spotifyReachable()).toBe(false);
    const b = (await q("SELECT state, next_probe_at, failures, last_error FROM sync_state WHERE uid = :u", { u: B }))[0];
    expect(b).toMatchObject({ state: "idle", next_probe_at: T0, failures: 0, last_error: "spotify-error" });
    // A next, a minute on, with the network fine: Spotify's 503 backs A off.
    clock += MIN;
    await q("UPDATE sync_state SET next_probe_at = :n WHERE uid = :a", { a: A, n: clock });
    await q("UPDATE sync_state SET next_probe_at = :far WHERE uid = :b", { b: B, far: T0 + 60 * MIN });
    await workerTick(s, net);
    const a = (await q("SELECT state, next_probe_at, failures FROM sync_state WHERE uid = :u", { u: A }))[0];
    expect(a.state).toBe("backoff");
    expect(Number(a.failures)).toBe(1);
    expect(Number(a.next_probe_at)).toBeGreaterThan(clock);
  });
});
