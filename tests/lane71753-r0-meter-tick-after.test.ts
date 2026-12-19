// Lane 71753, row R0 of lane 71734's table: meter the tick. cron-job.org's whole tick runs in
// after(), which starts beside the meter's own after() and so used to land in "(unattributed)"
// (request-meter.ts). meteredAfter gives that work its own `/api/cron/sync (after)` row, and
// meterTickCounts puts the tick's steps, harvests and rescans on its row for the day (uid "-").
// The real tick (sync/tick.ts) over the real app database, six users with memory stores and a
// scripted Spotify (tests/isolation/tick-harness.ts); Next's request scope is a real
// AsyncLocalStorage, and after() runs when the test drains it, as in tests/budget-meter.test.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const hooks = await vi.hoisted(async () => {
  const { AsyncLocalStorage } = await import("node:async_hooks");
  return {
    tasks: [] as unknown[],
    work: new AsyncLocalStorage(),
    action: new AsyncLocalStorage(),
  };
});

vi.mock("next/server", () => ({ after: (t: unknown) => void hooks.tasks.push(t) }));
vi.mock("next/dist/server/app-render/work-async-storage.external", () => ({ workAsyncStorage: hooks.work }));
vi.mock("next/dist/server/app-render/action-async-storage.external", () => ({ actionAsyncStorage: hooks.action }));
vi.mock("@/lib/auth", () => ({ tokenForTick: async () => null, auth: async () => null }));

const { appMeter, meterRequest, meterStart, meteredAfter, meterTickCounts } = await import("@/lib/budget/request-meter");
const { meterFlush } = await import("@/lib/db");
const { runTick } = await import("@/lib/sync/tick");
const { liveTickDeps } = await import("@/lib/sync/tick-deps");
const { mintUid } = await import("@/lib/identity");
const { getAppMeta } = await import("@/lib/app-db");
const { freshAppDb, seedUser } = await import("./isolation/harness");
const { EXT, memoryStepStore, stubCronSecrets, tickDeps, tickSpotify } = await import("./isolation/tick-harness");
const { rawClient, resetStore } = await import("./adversarial/helpers");

const UIDS = ["aaaaaaaaaaaa", "bbbbbbbbbbbb", "cccccccccccc", "dddddddddddd", "eeeeeeeeeeee", "ffffffffffff"].map(mintUid);
const NOW = Date.UTC(2026, 11, 19, 12, 0);
const MIN = 60_000;

function inRequest<T>(route: string, fn: () => T): T {
  return (hooks.work as unknown as { run<R>(s: unknown, f: () => R): R }).run({ route, isStaticGeneration: false }, fn);
}
/** Next's after(): callbacks run once the reply is out, promises are waited on. The meter's
 *  finish (registered first, at the gate) runs before the tick's work goes on. */
async function drainAfter(): Promise<void> {
  while (hooks.tasks.length) {
    const t = hooks.tasks.shift();
    if (typeof t === "function") await t();
    else await t;
  }
}
function burnCpu(ms: number): void {
  const t0 = process.cpuUsage();
  let x = 0;
  for (;;) {
    for (let i = 0; i < 20_000; i++) x = (x + i * i) % 1_000_003;
    const d = process.cpuUsage(t0);
    if ((d.user + d.system) / 1000 >= ms) return;
  }
}
function rebase(): void {
  const c = process.cpuUsage();
  (globalThis as unknown as { __lbMeter: { bookedUs: number } }).__lbMeter.bookedUs = c.user + c.system;
}
const day = (at: number) => new Date(at).toISOString().slice(0, 10);
const row = (route: string) => appMeter.rows().find((r) => r.route === route && r.uid === "-");

let db: ReturnType<typeof freshAppDb>;
let stores: Record<string, ReturnType<typeof memoryStepStore>>;

beforeEach(async () => {
  hooks.tasks.length = 0;
  await resetStore();
  db = freshAppDb();
  await getAppMeta("schema_version");
  for (const [i, uid] of UIDS.entries()) {
    await seedUser(db.raw(), { uid, status: "active", admin: i === 0 });
    await db.raw().execute({ sql: "INSERT INTO user_tokens (uid, blob, expires_at, granted_at) VALUES (?, 'v1.x', 0, 0)", args: [uid] });
  }
  stores = Object.fromEntries(UIDS.map((u) => [u, memoryStepStore(u)]));
  vi.stubGlobal(
    "fetch",
    tickSpotify(Object.fromEntries(UIDS.map((u) => [`at-${u}`, { player: { trackId: `${u}-now`, isPlaying: true, progressMs: 5_000 }, recent: [] }]))).fetch,
  );
  stubCronSecrets();
  vi.spyOn(console, "error").mockImplementation(() => {});
  // As if a flush just ran, an hour from now: nothing becomes due while a slow machine runs the
  // ticks, so every row stays in the aggregate, where the cases read it.
  appMeter.reset(Date.now() + 3_600_000);
  rebase();
}, 60_000);
afterEach(() => {
  db.close();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

/** One cron-job.org tick as the route runs it: the gate meters the request, the tick goes to after(). */
async function extTick(at: number, extra?: () => void): Promise<void> {
  const { deps } = tickDeps({ now: () => at, stores });
  deps.after = meteredAfter;
  deps.countTick = meterTickCounts;
  if (extra) {
    const read = stores[UIDS[0]].store.readProbe;
    stores[UIDS[0]].store.readProbe = async () => {
      extra();
      return read();
    };
  }
  await inRequest("/api/cron/sync", async () => {
    meterRequest(meterStart(), null);
    const r = await runTick(deps, EXT);
    expect(r.body).toEqual({ ok: true });
  });
  await drainAfter();
}

describe("R0: the tick's after() work is metered by name", { timeout: 60_000 }, () => {
  it("the production wiring hands the tick meteredAfter and meterTickCounts", () => {
    const deps = liveTickDeps();
    expect(deps.after).toBe(meteredAfter);
    expect(deps.countTick).toBe(meterTickCounts);
  });

  it("a 50 ms busy loop inside cron-job.org's after() lands in /api/cron/sync (after)", async () => {
    await extTick(NOW, () => burnCpu(50));
    const after = row("/api/cron/sync (after)");
    expect(after, JSON.stringify(appMeter.rows())).toBeDefined();
    expect(after!.cpuUs / 1000).toBeGreaterThan(45);
    expect(after!.invocations).toBe(0);
    // The request's own row is the one invocation, and it did not take the loop.
    expect(row("/api/cron/sync")!.invocations).toBe(1);
    expect(row("/api/cron/sync")!.cpuUs / 1000).toBeLessThan(45);
    expect((row("(unattributed)")?.cpuUs ?? 0) / 1000).toBeLessThan(45);
  });

  it("the tick's row counts its steps, harvests and rescans for the day, under no user", async () => {
    await extTick(NOW);
    const r = row("/api/cron/sync")!;
    expect(r.day).toBe(day(Date.now()));
    expect(r.steps).toBe(6);
    // Six first probes with no stored probe: the backstop harvests each (harvest-policy.ts).
    expect(r.harvests).toBe(6);
    expect(r.rescans).toBe(1);
    expect(appMeter.rows().filter((x) => x.uid !== "-")).toEqual([]);
    // The counts reach the telemetry store's row.
    await meterFlush(appMeter.rows());
    const c = await rawClient();
    const got = (await c.execute("SELECT steps, harvests, rescans FROM cpu_meter WHERE route = '/api/cron/sync' AND user_id = '-'")).rows[0];
    expect([got.steps, got.harvests, got.rescans]).toEqual([6, 6, 1]);
  });

  it("over a simulated stretch of ticks, (unattributed) is under 10% of the total", async () => {
    for (let i = 0; i < 10; i++) await extTick(NOW + i * 2 * MIN, () => burnCpu(2));
    // The instance's next request books whatever the process spent outside every row.
    await inRequest("/api/now-playing", async () => meterRequest(meterStart(), "u1"));
    await drainAfter();
    const rows = appMeter.rows();
    const total = rows.reduce((s, r) => s + r.cpuUs, 0);
    const unattributed = row("(unattributed)")?.cpuUs ?? 0;
    expect(unattributed / total, JSON.stringify(rows.map((r) => [r.route, Math.round(r.cpuUs / 1000)]))).toBeLessThan(0.1);
    expect(row("/api/cron/sync")!.invocations).toBe(10);
    expect(row("/api/cron/sync")!.steps).toBe(6 * 10);
  }, 120_000);

  it("work that settles before the request closes stays in the request's own row", async () => {
    await inRequest("/api/cron/sync", async () => {
      meterRequest(meterStart(), null);
      meteredAfter(Promise.resolve().then(() => burnCpu(20)));
      await new Promise((r) => setTimeout(r, 0));
    });
    await drainAfter();
    expect(row("/api/cron/sync (after)")).toBeUndefined();
    expect(row("/api/cron/sync")!.cpuUs / 1000).toBeGreaterThan(15);
  });
});
