// Lane 70622 (hand mutants over src/lib/budget/request-meter.ts): "The flush runs in after()"
// (:24) holds only if the after() callback's promise stays open until the write lands: Next
// keeps the function alive for that promise and no longer, so a flush left running past it is
// lost with an instance retired first, the meter erring low (lane 7647, F5). Each case here is
// red on one mutant: Q11 (`await` of the due flush at :158 made `void`) and Q12 (`await` of the
// trailing flush at :159 made `void`). The clock is vitest's fake one; the flush is a stand-in
// for db.ts's meterFlush that holds its write until the test releases it. No store, no fetch.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const hooks = await vi.hoisted(async () => {
  const { AsyncLocalStorage } = await import("node:async_hooks");
  return {
    tasks: [] as (() => unknown)[],
    work: new AsyncLocalStorage(),
    action: new AsyncLocalStorage(),
    flushes: [] as number[],
    release: [] as (() => void)[],
    hold: false,
  };
});

vi.mock("next/server", () => ({ after: (t: () => unknown) => void hooks.tasks.push(t) }));
vi.mock("next/dist/server/app-render/work-async-storage.external", () => ({ workAsyncStorage: hooks.work }));
vi.mock("next/dist/server/app-render/action-async-storage.external", () => ({ actionAsyncStorage: hooks.action }));
vi.mock("@/lib/db", () => ({
  meterFlush: async (rows: { invocations: number }[]) => {
    if (hooks.hold) await new Promise<void>((r) => hooks.release.push(r));
    hooks.flushes.push(rows.reduce((s, r) => s + r.invocations, 0));
  },
}));

const { FLUSH_EVERY_MS } = await import("@/lib/budget/meter");
const { appMeter, meterRequest, meterStart } = await import("@/lib/budget/request-meter");

/** One request on /api/now-playing; its after() started as its reply closes. */
function requestAfter(): { settled: () => boolean } {
  hooks.work.run({ route: "/api/now-playing", isStaticGeneration: false }, () => meterRequest(meterStart(), "u1"));
  let done = false;
  void Promise.all(hooks.tasks.splice(0).map((t) => t())).then(() => (done = true));
  return { settled: () => done };
}

beforeEach(() => {
  vi.useFakeTimers();
  hooks.tasks.length = 0;
  hooks.flushes.length = 0;
  hooks.release.length = 0;
  hooks.hold = false;
});
afterEach(() => {
  vi.useRealTimers();
});

describe("the meter's flush keeps its after() open until the write lands", () => {
  it("Q12: a finish whose counts are not due holds its after() until the trailing flush writes them", async () => {
    appMeter.reset(Date.now()); // as if a flush just ran: due in a minute
    const req = requestAfter();
    await vi.advanceTimersByTimeAsync(FLUSH_EVERY_MS / 2);
    expect(hooks.flushes).toEqual([]);
    expect(req.settled()).toBe(false); // still open: the function lives on for the trailing flush
    await vi.advanceTimersByTimeAsync(FLUSH_EVERY_MS / 2 + 1_000);
    expect(hooks.flushes).toEqual([1]);
    expect(req.settled()).toBe(true);
  });

  it("Q11: a finish whose counts are due holds its after() until that flush's write returns", async () => {
    appMeter.reset(0); // never flushed in this process: due now
    hooks.hold = true;
    const req = requestAfter();
    await vi.advanceTimersByTimeAsync(0);
    expect(hooks.release).toHaveLength(1); // the write is out
    expect(req.settled()).toBe(false);
    hooks.release[0]();
    await vi.advanceTimersByTimeAsync(0);
    expect(hooks.flushes).toEqual([1]);
    expect(req.settled()).toBe(true);
  });
});
