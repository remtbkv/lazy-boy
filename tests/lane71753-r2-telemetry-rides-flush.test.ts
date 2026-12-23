// Lane 71753, row R2 of lane 71734's table: telemetry rows ride the meter's flush. Each Spotify
// call wrote its own api_log row (spotify/client.ts -> db.ts logSpotifyRequest) and each harvest
// its own ledger row (db.ts ledgerAdd), one telemetry round trip apiece. Inside a metered request
// they now queue (budget/telemetry-queue.ts) and the meter writes them in one batch when the
// request's record (or the `(after)` row of the work it handed on) closes. Every statement sent
// to a store is counted by wrapping the libsql client; Next's request scope and after() are
// stood in for as in tests/budget-meter.test.ts.
import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";

const hooks = await vi.hoisted(async () => {
  const { AsyncLocalStorage } = await import("node:async_hooks");
  return {
    tasks: [] as unknown[],
    work: new AsyncLocalStorage(),
    action: new AsyncLocalStorage(),
    sent: { requests: 0, statements: [] as string[] },
  };
});

vi.mock("next/server", () => ({ after: (t: unknown) => void hooks.tasks.push(t) }));
vi.mock("next/dist/server/app-render/work-async-storage.external", () => ({ workAsyncStorage: hooks.work }));
vi.mock("next/dist/server/app-render/action-async-storage.external", () => ({ actionAsyncStorage: hooks.action }));
vi.mock("@/lib/auth", () => ({ tokenForTick: async () => null, auth: async () => null }));
// Every request a client sends: an execute is one, a batch is one however many statements it holds.
vi.mock("@libsql/client", async (importOriginal) => {
  const m = await importOriginal<typeof import("@libsql/client")>();
  const sqlOf = (s: unknown) => (typeof s === "string" ? s : String((s as { sql: string }).sql));
  return {
    ...m,
    createClient: (cfg: Parameters<typeof m.createClient>[0]) => {
      const c = m.createClient(cfg);
      const execute = c.execute.bind(c);
      const batch = c.batch.bind(c);
      c.execute = ((s: Parameters<typeof execute>[0], a?: unknown) => {
        hooks.sent.requests++;
        hooks.sent.statements.push(sqlOf(s));
        return (execute as (x: unknown, y?: unknown) => ReturnType<typeof execute>)(s, a);
      }) as typeof c.execute;
      c.batch = ((s: Parameters<typeof batch>[0], mode?: Parameters<typeof batch>[1]) => {
        hooks.sent.requests++;
        for (const x of s) hooks.sent.statements.push(sqlOf(x));
        return batch(s, mode);
      }) as typeof c.batch;
      return c;
    },
  };
});

const { appMeter, meterRequest, meterStart, meteredAfter } = await import("@/lib/budget/request-meter");
const { queuedTelemetry, TELEMETRY_MAX_TRIES } = await import("@/lib/budget/telemetry-queue");
const { ledgerAdd, logSpotifyRequest } = await import("@/lib/db");
const { spotifyClient } = await import("@/lib/spotify");
const { mintUid } = await import("@/lib/identity");
const { rawClient, resetStore } = await import("./adversarial/helpers");

const U = mintUid("aaaaaaaaaaaa");

function inRequest<T>(route: string, fn: () => T): T {
  return (hooks.work as unknown as { run<R>(s: unknown, f: () => R): R }).run({ route, isStaticGeneration: false }, fn);
}
async function drainAfter(): Promise<void> {
  while (hooks.tasks.length) {
    const t = hooks.tasks.shift();
    if (typeof t === "function") await t();
    else await t;
  }
}
const sentTelemetry = () => hooks.sent.statements.filter((s) => /api_log|usage_ledger|cpu_meter/.test(s)).length;
async function count(table: string): Promise<number> {
  const c = await rawClient();
  return Number((await c.execute(`SELECT count(*) AS n FROM ${table}`)).rows[0].n);
}
function resetSent(): void {
  hooks.sent.requests = 0;
  hooks.sent.statements.length = 0;
}
/** A settled moment: every fire-and-forget log write has reached the client. */
const settle = () => new Promise((r) => setTimeout(r, 20));

beforeEach(async () => {
  hooks.tasks.length = 0;
  await resetStore();
  await rawClient();
  // As if a flush just ran: the meter's own rows stay pending, only the queue is written. An hour
  // ahead, so converge/final's trailing flush (lane 7647 F5) finds nothing due within a
  // function's limit and returns at once (lane 71758, as 53acdea9 did for the R0 test).
  appMeter.reset(Date.now() + 3_600_000);
  vi.stubGlobal("fetch", async () => new Response(null, { status: 204 }));
  resetSent();
});
afterEach(async () => {
  vi.unstubAllGlobals();
  // A refusing-store case that failed midway leaves the table renamed; the next case needs it.
  const c = await rawClient();
  const off = await c.execute("SELECT 1 FROM sqlite_master WHERE name = 'api_log_off'");
  if (off.rows.length) await c.execute("ALTER TABLE api_log_off RENAME TO api_log");
});

describe("R2: telemetry rows ride the meter's flush", () => {
  it("100 Spotify calls in one request make one telemetry request, after the reply", async () => {
    const sp = spotifyClient(U, async () => ({ uid: U, accessToken: "at" }), false, "now-playing");
    await inRequest("/api/now-playing", async () => {
      meterRequest(meterStart(), U);
      for (let i = 0; i < 100; i++) await sp.resources.playerState();
      await settle();
    });
    expect(sentTelemetry()).toBe(0);
    expect(queuedTelemetry()).toBe(100);
    await drainAfter();
    expect(hooks.sent.requests).toBe(1);
    expect(queuedTelemetry()).toBe(0);
    expect(await count("api_log")).toBe(100);
  });

  it("a ledger row rides the same batch", async () => {
    await inRequest("/api/sync", async () => {
      meterRequest(meterStart(), U);
      await ledgerAdd("sync_tick_steady", 3);
      await logSpotifyRequest({ method: "GET", path: "/me/player", status: 204, retryAfter: null, source: "x", uid: U });
    });
    await drainAfter();
    expect(hooks.sent.requests).toBe(1);
    const c = await rawClient();
    expect((await c.execute("SELECT reader, calls, modeled_rows FROM usage_ledger")).rows.map((r) => [r.reader, r.calls, r.modeled_rows])).toEqual([
      ["sync_tick_steady", 1, 3],
    ]);
  });

  it("a refusing store keeps the rows, and the next flush carries them", async () => {
    const c = await rawClient();
    await c.execute("ALTER TABLE api_log RENAME TO api_log_off");
    await inRequest("/api/now-playing", async () => {
      meterRequest(meterStart(), U);
      for (let i = 0; i < 5; i++) await logSpotifyRequest({ method: "GET", path: "/me/player", status: 204, retryAfter: null, uid: U });
    });
    await drainAfter();
    expect(queuedTelemetry()).toBe(5);
    await c.execute("ALTER TABLE api_log_off RENAME TO api_log");
    await inRequest("/api/now-playing", async () => {
      meterRequest(meterStart(), U);
      await logSpotifyRequest({ method: "GET", path: "/me/player", status: 200, retryAfter: null, uid: U });
    });
    await drainAfter();
    expect(queuedTelemetry()).toBe(0);
    expect(await count("api_log")).toBe(6);
  });

  it("a row the store keeps refusing is dropped after three tries, so one bad row cannot hold the queue", async () => {
    const c = await rawClient();
    await c.execute("ALTER TABLE api_log RENAME TO api_log_off");
    for (let i = 0; i < TELEMETRY_MAX_TRIES; i++) {
      await inRequest("/api/now-playing", async () => {
        meterRequest(meterStart(), U);
        if (i === 0) await logSpotifyRequest({ method: "GET", path: "/me/player", status: 204, retryAfter: null, uid: U });
      });
      await drainAfter();
    }
    expect(queuedTelemetry()).toBe(0);
    await c.execute("ALTER TABLE api_log_off RENAME TO api_log");
  });

  it("work handed to meteredAfter queues its rows until its own (after) row closes, then writes them in one batch", async () => {
    let go!: () => void;
    const gate = new Promise<void>((r) => (go = r));
    await inRequest("/api/cron/sync", async () => {
      meterRequest(meterStart(), null);
      meteredAfter(
        (async () => {
          await gate;
          for (let i = 0; i < 12; i++) await logSpotifyRequest({ method: "GET", path: "/me/player", status: 204, retryAfter: null, source: "cron-probe", uid: U });
          await ledgerAdd("sync_tick_steady", 1);
        })(),
      );
    });
    // The meter's finish runs first (the reply is out), then the tick's work.
    const finish = hooks.tasks.shift() as () => Promise<void>;
    await finish();
    resetSent();
    go();
    await drainAfter();
    expect(hooks.sent.requests).toBe(1);
    expect(await count("api_log")).toBe(12);
  });

  it("outside a metered request a row is written at once, as before", async () => {
    await logSpotifyRequest({ method: "GET", path: "/me/player", status: 204, retryAfter: null, uid: U });
    expect(queuedTelemetry()).toBe(0);
    expect(await count("api_log")).toBe(1);
    // In a request scope the meter never opened (no gate passed), too.
    await inRequest("/login", async () => {
      await logSpotifyRequest({ method: "GET", path: "/me", status: 200, retryAfter: null, uid: U });
    });
    expect(await count("api_log")).toBe(2);
  });
});
