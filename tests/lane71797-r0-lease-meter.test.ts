// Lane 71797, design c unit 4 (R0's rows for the gate, lane 71781 §6): once the worker runs the
// tick, Vercel's share of it is the standby's /api/cron/sync rows and the lease's. The lease is
// metered at its secret check (cron-auth.ts leaseAuthorized), so its CPU lands in its own
// `/api/cron/lease` row of cpu_meter, an authorized call and a refused one alike (a flood of
// refused calls shows as invocations). Next's request scope is a real AsyncLocalStorage, as in
// tests/budget-meter.test.ts.
import { beforeEach, describe, expect, it, vi } from "vitest";

const hooks = await vi.hoisted(async () => {
  const { AsyncLocalStorage } = await import("node:async_hooks");
  return { tasks: [] as (() => unknown)[], work: new AsyncLocalStorage(), action: new AsyncLocalStorage() };
});

vi.mock("next/server", () => ({ after: (t: () => unknown) => void hooks.tasks.push(t) }));
vi.mock("next/dist/server/app-render/work-async-storage.external", () => ({ workAsyncStorage: hooks.work }));
vi.mock("next/dist/server/app-render/action-async-storage.external", () => ({ actionAsyncStorage: hooks.action }));

const { appMeter } = await import("@/lib/budget/request-meter");
const { leaseAuthorized } = await import("@/lib/cron-auth");
const { mintUid } = await import("@/lib/identity");
const { runLease } = await import("@/lib/tick-lease");

const A = mintUid("aaaaaaaaaaaa");
const ROUTE = "/api/cron/lease";

function inRequest<T>(fn: () => T): T {
  return (hooks.work as unknown as { run<R>(s: unknown, f: () => R): R }).run({ route: ROUTE, isStaticGeneration: false }, fn);
}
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
const row = () => appMeter.rows().find((r) => r.route === ROUTE && r.uid === "-");

beforeEach(() => {
  hooks.tasks.length = 0;
  appMeter.reset(Date.now());
  // As if a trailing flush were already waiting, so drainAfter() does not wait out converge's minute
  // (lane 7647; tests/budget-meter.test.ts does the same). Land 71758.
  (globalThis as unknown as { __lbMeter: { trailing: boolean } }).__lbMeter.trailing = true;
  vi.stubEnv("TICK_SECRET", "t".repeat(40));
  vi.spyOn(console, "log").mockImplementation(() => {});
});

describe("the lease's own meter row", () => {
  it("an authorized lease's CPU lands in /api/cron/lease, and a refused one counts an invocation", async () => {
    const deps = {
      now: Date.now,
      authorized: leaseAuthorized,
      signups: () => "invite" as const,
      friendsLinking: () => false,
      leasable: async () => [A],
      tokenFor: async () => {
        burnCpu(30);
        return { uid: A, accessToken: "at", refreshToken: "rt", expiresAt: Date.now() / 1000 + 3600 };
      },
      mintStoreToken: async () => "jwt",
      telemetryToken: () => null,
      record: async () => {},
    };
    const r = await inRequest(() => runLease(deps, `Bearer ${"t".repeat(40)}`, async () => ({ uids: [A] })));
    expect(r.status).toBe(200);
    await drainAfter();
    expect(row()?.invocations).toBe(1);
    expect(row()!.cpuUs).toBeGreaterThanOrEqual(25_000);
    const refused = await inRequest(() => runLease(deps, "Bearer wrong", async () => ({})));
    expect(refused.status).toBe(401);
    await drainAfter();
    expect(row()?.invocations).toBe(2);
  });
});
