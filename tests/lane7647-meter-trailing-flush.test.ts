// Lane 7647, finding F5 of lane 7613's audit: a request's finish flushes the CPU meter only when
// the aggregate is due (meter.ts: a minute since the last attempt, or 200 invocations), so the
// counts of a burst's last minute waited in process memory for the instance's next request, and
// an instance retired first took them with it: the meter erred low, against meter.ts's "errs
// high". The fix holds one trailing flush in after() while counts are pending. The meter's clock
// is vitest's fake one and its flush a stand-in for db.ts's meterFlush; Next's request scope is
// a real AsyncLocalStorage, and each request's after() starts as its reply closes.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const hooks = await vi.hoisted(async () => {
  const { AsyncLocalStorage } = await import("node:async_hooks");
  return {
    tasks: [] as (() => unknown)[],
    work: new AsyncLocalStorage(),
    action: new AsyncLocalStorage(),
    /** Invocations each successful flush wrote. */
    flushes: [] as number[],
    attempts: 0,
    refuse: false,
  };
});

vi.mock("next/server", () => ({ after: (t: () => unknown) => void hooks.tasks.push(t) }));
vi.mock("next/dist/server/app-render/work-async-storage.external", () => ({ workAsyncStorage: hooks.work }));
vi.mock("next/dist/server/app-render/action-async-storage.external", () => ({ actionAsyncStorage: hooks.action }));
vi.mock("@/lib/db", () => ({
  meterFlush: async (rows: { invocations: number }[]) => {
    hooks.attempts++;
    if (hooks.refuse) throw new Error("telemetry store refused");
    hooks.flushes.push(rows.reduce((s, r) => s + r.invocations, 0));
  },
}));

const { FLUSH_EVERY_INVOCATIONS, FLUSH_EVERY_MS } = await import("@/lib/budget/meter");
const { appMeter, meterRequest, meterStart } = await import("@/lib/budget/request-meter");

const pendingInvocations = () => appMeter.rows().reduce((s, r) => s + r.invocations, 0);
const flushed = () => hooks.flushes.reduce((s, n) => s + n, 0);

/** `n` requests on one instance, `gapMs` apart, each one's after() started as its reply closes
 *  (not awaited: Next keeps the function alive for them). Their after() promises. */
async function burst(n: number, gapMs: number): Promise<unknown[]> {
  const running: unknown[] = [];
  for (let i = 0; i < n; i++) {
    hooks.work.run({ route: "/api/now-playing", isStaticGeneration: false }, () => meterRequest(meterStart(), "u1"));
    running.push(...hooks.tasks.splice(0).map((t) => t()));
    await vi.advanceTimersByTimeAsync(gapMs);
  }
  return running;
}

beforeEach(() => {
  vi.useFakeTimers();
  hooks.tasks.length = 0;
  hooks.flushes.length = 0;
  hooks.attempts = 0;
  hooks.refuse = false;
  // As if a flush just ran: every request below finishes inside the minute, none due by the clock.
  appMeter.reset(Date.now());
});
afterEach(() => {
  vi.useRealTimers();
});

describe("the meter's trailing flush (lane 7647, F5)", () => {
  it("a burst of 5 requests within a minute ends with all 5 written, in one flush", async () => {
    const running = await burst(5, 1_000);
    expect(hooks.flushes).toEqual([]); // nothing due yet: no write per request
    await vi.advanceTimersByTimeAsync(FLUSH_EVERY_MS);
    await Promise.all(running);
    expect(flushed()).toBe(5);
    expect(hooks.flushes).toHaveLength(1);
    expect(pendingInvocations()).toBe(0);
  });

  it("300 requests within a minute are all written, with no more flushes than the due rule plus one", async () => {
    const n = 300;
    const running = await burst(n, 100);
    await vi.advanceTimersByTimeAsync(2 * FLUSH_EVERY_MS);
    await Promise.all(running);
    expect(flushed()).toBe(n);
    // The due rule alone flushes once per 200 invocations inside the minute.
    expect(hooks.flushes.length).toBeLessThanOrEqual(Math.floor(n / FLUSH_EVERY_INVOCATIONS) + 1);
    expect(pendingInvocations()).toBe(0);
  });

  it("a refused trailing flush keeps its counts and does not hold the function retrying", async () => {
    hooks.refuse = true;
    const running = await burst(5, 1_000);
    await vi.advanceTimersByTimeAsync(FLUSH_EVERY_MS);
    await Promise.all(running); // the after() settles after one attempt
    expect(hooks.attempts).toBe(1);
    expect(pendingInvocations()).toBe(5);
    await vi.advanceTimersByTimeAsync(5 * FLUSH_EVERY_MS);
    expect(hooks.attempts).toBe(1); // the instance's next request carries them
  });

  // Lane 7675: the trailing flush writes only when `due` would. A 200-invocation flush at ~20 s
  // moves the last attempt while the trailing flush sleeps toward 60 s; on waking it must wait
  // for a minute past that flush, not write the remaining 100 early.
  it("a count flush during the wait moves the trailing flush a minute past it", async () => {
    const running = await burst(300, 100); // the 200th finish flushes at 19.9 s; the burst ends at 30 s
    expect(hooks.flushes).toEqual([200]);
    await vi.advanceTimersByTimeAsync(31_000); // 61 s: the trailing flush woke at 60 s, 40 s after the last attempt
    expect(hooks.flushes).toEqual([200]);
    await vi.advanceTimersByTimeAsync(20_000); // 81 s: a minute past the count flush
    await Promise.all(running);
    expect(hooks.flushes).toEqual([200, 100]);
  });

  // Lane 7675: a finish late in its function's run does not hold after() past the limit.
  it("a finish too near its function's limit leaves its counts and settles at once", async () => {
    hooks.work.run({ route: "/api/cron/sync", isStaticGeneration: false }, () => meterRequest(meterStart(), "-"));
    await vi.advanceTimersByTimeAsync(250_000); // the request ran 250 s of its 300 s
    appMeter.reset(Date.now()); // as if a flush just ran: its counts are not due for a minute
    let settled = false;
    void Promise.all(hooks.tasks.splice(0).map((t) => t())).then(() => (settled = true));
    await vi.advanceTimersByTimeAsync(0);
    expect(settled).toBe(true);
    expect(pendingInvocations()).toBe(1);
    expect(hooks.attempts).toBe(0);
  });

  // Lane 7735: the guard's 10 s of room, from both sides. A wait ending at 295 s (inside the
  // last 10 s) leaves the counts; one ending at 285 s holds and flushes them.
  it.each([
    [235_000, false],
    [225_000, true],
  ])("a finish after %i ms, its wait ending 60 s later: flushed %s", async (ranMs, flushes) => {
    hooks.work.run({ route: "/api/cron/sync", isStaticGeneration: false }, () => meterRequest(meterStart(), "-"));
    await vi.advanceTimersByTimeAsync(ranMs);
    appMeter.reset(Date.now()); // as if a flush just ran: its counts are due in 60 s
    const running = hooks.tasks.splice(0).map((t) => t());
    await vi.advanceTimersByTimeAsync(FLUSH_EVERY_MS);
    await Promise.all(running);
    expect(hooks.flushes).toEqual(flushes ? [1] : []);
    expect(pendingInvocations()).toBe(flushes ? 0 : 1);
  });
});
