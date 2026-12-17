// Lane 70622 (hand mutants over src/lib/budget/request-meter.ts): the request meter in a fresh
// process, where nothing has booted it yet. Three promises of the file's header with no test
// that a one-line change breaks: outside a request the meter records nothing (Q3: `!scope ||`
// dropped at :116 recorded a (boot) row), the process's CPU before its first metered request is
// one `(boot)` row and the rows never hold more CPU than the process spent while requests do not
// overlap (Q7: `shared.booted = true;` dropped at :123; Q16: `shared.bookedUs = upTo;` dropped
// at :224, each re-counted CPU on every finish), and the key's day is the UTC day (Q2: utcDay on
// the server's local calendar day). The flush is a stub: no store, no fetch, no Spotify.
import { afterEach, describe, expect, it, vi } from "vitest";

const hooks = await vi.hoisted(async () => {
  const { AsyncLocalStorage } = await import("node:async_hooks");
  return {
    tasks: [] as (() => unknown)[],
    work: new AsyncLocalStorage(),
    action: new AsyncLocalStorage(),
  };
});

vi.mock("next/server", () => ({ after: (t: () => unknown) => void hooks.tasks.push(t) }));
vi.mock("next/dist/server/app-render/work-async-storage.external", () => ({ workAsyncStorage: hooks.work }));
vi.mock("next/dist/server/app-render/action-async-storage.external", () => ({ actionAsyncStorage: hooks.action }));
vi.mock("@/lib/db", () => ({ meterFlush: async () => {} }));

const { appMeter, meterRequest, meterStart } = await import("@/lib/budget/request-meter");

const shared = () =>
  (globalThis as unknown as { __lbMeter: { booted: boolean; bookedUs: number; trailing: boolean } }).__lbMeter;
const inRequest = (route: string, fn: () => void) => hooks.work.run({ route, isStaticGeneration: false }, fn);
async function drainAfter(): Promise<void> {
  while (hooks.tasks.length) await hooks.tasks.shift()!();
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
const cpuNow = () => {
  const c = process.cpuUsage();
  return c.user + c.system;
};

afterEach(() => {
  vi.useRealTimers();
  delete process.env.TZ;
});

describe("the request meter in a fresh process", { shuffle: false }, () => {
  // First in the file on purpose: the process has not booted the meter yet.
  it("Q3: outside a request it records nothing, not even the cold start's row", () => {
    expect(shared().booted).toBe(false);
    meterRequest(meterStart(), "u1");
    expect(appMeter.rows()).toEqual([]);
    expect(hooks.tasks).toEqual([]);
    expect(shared().booted).toBe(false);
  });

  it("Q7/Q16: one (boot) row, and over four sequential requests the rows hold the process's CPU, never more and at most 100 ms less", async () => {
    // As if a trailing flush were already waiting: no finish below waits out its minute.
    shared().trailing = true;
    appMeter.reset(Date.now());
    for (const route of ["/api/now-playing", "/home", "/api/sync", "/api/now-playing"]) {
      inRequest(route, () => meterRequest(meterStart(), "u1"));
      await drainAfter();
      burnCpu(20); // CPU between requests: the next finish books it as (unattributed)
    }
    const rows = appMeter.rows();
    expect(rows.filter((r) => r.route === "(boot)")).toHaveLength(1);
    const heldUs = rows.reduce((s, r) => s + r.cpuUs, 0);
    expect(heldUs).toBeLessThanOrEqual(cpuNow());
    // The rows hold the process's CPU up to the last finish, so little more than the last 20 ms
    // burn is missing (100 ms of slack for other threads under load).
    expect(heldUs).toBeGreaterThan(cpuNow() - 100_000);
    expect(rows.filter((r) => r.route !== "(boot)" && r.route !== "(unattributed)").reduce((s, r) => s + r.invocations, 0)).toBe(4);
  });

  it("Q2: the key's day is the UTC day whatever the server's zone", async () => {
    shared().trailing = true;
    appMeter.reset(Date.now());
    process.env.TZ = "America/New_York";
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-12T02:00:00Z")); // Dec 11, 9 PM in New York
    inRequest("/api/cron/sync", () => meterRequest(meterStart(), null));
    await drainAfter();
    const days = [...new Set(appMeter.rows().map((r) => r.day))];
    expect(days).toEqual(["2026-12-12"]);
  });
});
