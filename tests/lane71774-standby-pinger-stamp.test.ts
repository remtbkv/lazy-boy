// Lane 71774, finding 71774-2: the route's standby queue (sync/handoff.ts standbyQueue, which
// liveTickDeps wraps around every route tick) dropped stampTick's `pinger`, so on the deployed
// d5ba354b the route never wrote `tick_at:zenbook` or `tick_at:ext`, the stamps the hourly health
// check reads to see each pinger reach the app (lane 71784 F6; health.ts PINGER_QUIET_MS). Read on
// production's lazyboy-app at 11:07Z on Dec 20: no `tick_at:ext` row, after cron-job.org had pinged
// the new build for 13 minutes. Known answers, over the route's own deps and the real app database:
// each pinger's call stamps its own key, with the worker silent (the route is the tick) and while
// the worker lives (the route stands by and writes no tick stamp).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getAppMeta } from "@/lib/app-db";
import { cronCaller } from "@/lib/cron-auth";
import { mintUid, type Uid } from "@/lib/identity";
import { PHASE3_TICK, runTick, type TickDeps } from "@/lib/sync/tick";
import { liveTickDeps } from "@/lib/sync/tick-deps";
import { freshAppDb, seedUser } from "./isolation/harness";
import { EXT, ZEN, memoryStepStore, stubCronSecrets, tickSpotify, tokenSource, type Script } from "./isolation/tick-harness";

const A: Uid = mintUid("aaaaaaaaaaaa");
const NOW = Date.UTC(2026, 11, 20, 11, 1);
const MIN = 60_000;

let db: ReturnType<typeof freshAppDb>;
const q = async (sql: string, args: Record<string, string | number | null> = {}) => (await db.raw().execute({ sql, args })).rows;
const healthy = (uid: string): Script => ({ player: { trackId: `${uid}-now`, isPlaying: true, progressMs: 5_000 }, recent: [] });

async function routeTick(now: number, auth: string) {
  const store = memoryStepStore(A);
  const afters: Promise<unknown>[] = [];
  const deps: TickDeps = {
    ...liveTickDeps(),
    now: () => now,
    caller: cronCaller,
    storeFor: () => store.store,
    tokenFor: tokenSource({}),
    after: (w) => void afters.push(w),
    budgetMode: async () => "normal",
    config: { ...PHASE3_TICK, signups: "invite" },
  };
  const r = await runTick(deps, auth);
  for (let i = 0; i < afters.length; i++) await afters[i];
  return r;
}

beforeEach(async () => {
  db = freshAppDb();
  await getAppMeta("schema_version");
  await seedUser(db.raw(), { uid: A, status: "active", admin: true });
  await q("INSERT INTO user_tokens (uid, blob, expires_at, granted_at) VALUES (:u, 'v1.x', 0, 0)", { u: A });
  await q("INSERT INTO sync_state (uid, state, next_probe_at) VALUES (:a, 'idle', :n)", { a: A, n: NOW + 10 * MIN });
  vi.stubGlobal("fetch", tickSpotify({ [`at-${A}`]: healthy(A) }).fetch);
  stubCronSecrets();
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  db.close();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("each pinger's call stamps its own key through the route", () => {
  it("worker silent: cron-job.org's call stamps tick_at:ext and the tick, the Zenbook's a minute on tick_at:zenbook", async () => {
    await routeTick(NOW, EXT);
    expect(await getAppMeta("tick_at:ext")).toBe(String(NOW));
    expect(await getAppMeta("tick_at")).toBe(String(NOW));
    await routeTick(NOW + MIN, ZEN);
    expect(await getAppMeta("tick_at:zenbook")).toBe(String(NOW + MIN));
    expect(await getAppMeta("tick_at")).toBe(String(NOW + MIN));
  });

  it("worker alive: each call still stamps its pinger, and the route writes no tick stamp", async () => {
    await q("INSERT INTO app_meta (key, value) VALUES ('worker_at', :v)", { v: String(NOW - 20_000) });
    await routeTick(NOW, EXT);
    await routeTick(NOW + MIN, ZEN);
    expect(await getAppMeta("tick_at:ext")).toBe(String(NOW));
    expect(await getAppMeta("tick_at:zenbook")).toBe(String(NOW + MIN));
    expect(await getAppMeta("tick_at")).toBeNull();
  });

  it("worker alive and the pinger stamp's write fails: the standby still answers its tick", async () => {
    await q("INSERT INTO app_meta (key, value) VALUES ('worker_at', :v)", { v: String(NOW - 20_000) });
    const appDb = await import("@/lib/app-db");
    const real = appDb.setAppMeta;
    const spy = vi.spyOn(appDb, "setAppMeta").mockImplementation(async (k, v) => {
      if (k.startsWith("tick_at:")) throw new Error("store down");
      return real(k, v);
    });
    const r = await routeTick(NOW, ZEN);
    expect(r.status).toBe(200);
    expect((r.body as { skipped?: string }).skipped).toBeUndefined();
    spy.mockRestore();
  });
});
