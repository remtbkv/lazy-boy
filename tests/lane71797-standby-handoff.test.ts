// Lane 71797, design c unit 3 (lane 71781 §4c, §6): Vercel's /api/cron/sync as the Zenbook tick
// worker's standby. The route's own deps (tick-deps.ts liveTickDeps, its queue under test) over
// the real app database, with each user's store in memory and a Spotify scripted per bearer.
// Known answers: with the worker's `worker_at` 60 s old the route claims nobody due now and writes
// no stamp; a user 4 minutes overdue is served by it and one 1 minute overdue is not; with the
// stamp 6 minutes old, or one far in the future, the route stamps and serves everyone due.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getAppMeta } from "@/lib/app-db";
import { cronCaller } from "@/lib/cron-auth";
import { mintUid, type Uid } from "@/lib/identity";
import { PHASE3_TICK, runTick, type TickDeps } from "@/lib/sync/tick";
import { liveTickDeps } from "@/lib/sync/tick-deps";
import { freshAppDb, seedUser } from "./isolation/harness";
import { EXT, ZEN, memoryStepStore, stubCronSecrets, tickSpotify, tokenSource, type Script } from "./isolation/tick-harness";

const A: Uid = mintUid("aaaaaaaaaaaa");
const B: Uid = mintUid("bbbbbbbbbbbb");
const NOW = Date.UTC(2026, 11, 19, 8, 1);
const MIN = 60_000;

let db: ReturnType<typeof freshAppDb>;
const q = async (sql: string, args: Record<string, string | number | null> = {}) => (await db.raw().execute({ sql, args })).rows;
const healthy = (uid: string): Script => ({ player: { trackId: `${uid}-now`, isPlaying: true, progressMs: 5_000 }, recent: [] });

/** The route's deps as production builds them, with the stores, tokens, clock and after() the
 *  simulation needs. The queue is liveTickDeps's own. */
function routeDeps(now: number) {
  const stores = { [A]: memoryStepStore(A), [B]: memoryStepStore(B) };
  const afters: Promise<unknown>[] = [];
  const deps: TickDeps = {
    ...liveTickDeps(),
    now: () => now,
    caller: cronCaller,
    storeFor: (u) => stores[u.uid].store,
    tokenFor: tokenSource({}),
    after: (w) => void afters.push(w),
    budgetMode: async () => "normal",
    config: { ...PHASE3_TICK, signups: "invite" },
  };
  return { deps, afters };
}

async function routeTick(now: number, auth = EXT) {
  const { deps, afters } = routeDeps(now);
  const r = await runTick(deps, auth);
  // cron-job.org's tick runs in after(): wait for it, and for whatever it handed on.
  for (let i = 0; i < afters.length; i++) await afters[i];
  return r;
}

const servedAt = async (uid: string) => (await q("SELECT last_ok_at FROM sync_state WHERE uid = :u", { u: uid }))[0]?.last_ok_at ?? null;

beforeEach(async () => {
  db = freshAppDb();
  await getAppMeta("schema_version");
  await seedUser(db.raw(), { uid: A, status: "active", admin: true });
  await seedUser(db.raw(), { uid: B, status: "active" });
  for (const u of [A, B]) await q("INSERT INTO user_tokens (uid, blob, expires_at, granted_at) VALUES (:u, 'v1.x', 0, 0)", { u });
  vi.stubGlobal("fetch", tickSpotify({ [`at-${A}`]: healthy(A), [`at-${B}`]: healthy(B) }).fetch);
  stubCronSecrets();
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  db.close();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("the route while the worker lives", () => {
  it("worker_at 60 s old: claims nobody due now and writes no stamp", async () => {
    await q("INSERT INTO app_meta (key, value) VALUES ('worker_at', :v)", { v: String(NOW - MIN) });
    await q("INSERT INTO sync_state (uid, state, next_probe_at) VALUES (:a, 'idle', :n), (:b, 'idle', :n)", { a: A, b: B, n: NOW });
    await routeTick(NOW);
    expect(await servedAt(A)).toBeNull();
    expect(await servedAt(B)).toBeNull();
    expect(await getAppMeta("tick_at")).toBeNull();
    // The Zenbook's secret and Vercel's daily cron get the same standby.
    const r = await routeTick(NOW + 30_000, ZEN);
    expect(r.detail?.steps).toEqual([]);
    expect(await getAppMeta("tick_at")).toBeNull();
  });

  it("serves a user the worker left 4 minutes overdue, not one 1 minute overdue", async () => {
    await q("INSERT INTO app_meta (key, value) VALUES ('worker_at', :v)", { v: String(NOW - MIN) });
    await q("INSERT INTO sync_state (uid, state, next_probe_at) VALUES (:a, 'idle', :na), (:b, 'idle', :nb)", { a: A, na: NOW - 4 * MIN, b: B, nb: NOW - MIN });
    await routeTick(NOW);
    expect(await servedAt(A)).toBe(NOW);
    expect(await servedAt(B)).toBeNull();
  });
});

describe("the route once the worker is silent", () => {
  it("worker_at 6 minutes old: stamps, and serves everyone due", async () => {
    await q("INSERT INTO app_meta (key, value) VALUES ('worker_at', :v)", { v: String(NOW - 6 * MIN) });
    await q("INSERT INTO sync_state (uid, state, next_probe_at) VALUES (:a, 'idle', :n), (:b, 'idle', :n)", { a: A, b: B, n: NOW });
    await routeTick(NOW);
    expect(await servedAt(A)).toBe(NOW);
    expect(await servedAt(B)).toBe(NOW);
    expect(await getAppMeta("tick_at")).toBe(String(NOW));
  });

  it("no worker_at at all, or one 10 minutes in the future: the route is the tick", async () => {
    await routeTick(NOW);
    expect(await servedAt(A)).toBe(NOW);
    await q("INSERT INTO app_meta (key, value) VALUES ('worker_at', :v)", { v: String(NOW + 10 * MIN) });
    await q("UPDATE sync_state SET next_probe_at = :n", { n: NOW + MIN });
    await routeTick(NOW + MIN);
    expect(await servedAt(A)).toBe(NOW + MIN);
    expect(await servedAt(B)).toBe(NOW + MIN);
  });
});
