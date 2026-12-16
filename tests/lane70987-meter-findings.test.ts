// Lane 70987 (seeded simulation of src/lib/budget/request-meter.ts): two shrunk cases where a
// gated request's clock (meterStart, taken before require-user.ts's `await auth()`) starts
// before its meterRequest registers it, so for that await the meter does not know the request
// exists, and one control. Each case is the shrunk form of a generated sitting (seed and case
// index named per case) with the process CPU a scripted counter in microseconds. Next's request
// scope and after() are stand-ins the test sets per request; the flush is a recorder. Vitest's
// fake clock; no store, no fetch, no Spotify.
// Lane 71034 landed it with the fix (a reading meterStart registers until its meterRequest or a
// throwing auth() releases it) and added the release case: real require-user.ts, auth() stubbed.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const hooks = vi.hoisted(() => ({
  store: undefined as undefined | { route: string; isStaticGeneration: boolean },
  afters: [] as (() => unknown)[],
  cpu: 0,
  written: [] as { route: string; cpuUs: number }[],
}));

vi.mock("@/lib/auth", () => ({
  auth: async () => {
    throw new Error("auth() threw");
  },
}));
vi.mock("server-only", () => ({}));
vi.mock("next/server", () => ({ after: (t: () => unknown) => void hooks.afters.push(t) }));
vi.mock("next/dist/server/app-render/work-async-storage.external", () => ({
  workAsyncStorage: { getStore: () => hooks.store },
}));
vi.mock("next/dist/server/app-render/action-async-storage.external", () => ({
  actionAsyncStorage: { getStore: () => undefined },
}));
vi.mock("@/lib/db", () => ({
  meterFlush: async (rows: { route: string; cpuUs: number }[]) => void hooks.written.push(...rows),
}));

type Meter = typeof import("@/lib/budget/request-meter");
let m: Meter;
const running: unknown[] = [];

beforeEach(async () => {
  vi.useFakeTimers({ now: Date.UTC(2026, 11, 15, 12) });
  hooks.store = undefined;
  hooks.afters.length = 0;
  hooks.written.length = 0;
  running.length = 0;
  vi.spyOn(process, "cpuUsage").mockImplementation((() => ({ user: hooks.cpu, system: 0 })) as typeof process.cpuUsage);
  delete (globalThis as unknown as { __lbMeter?: unknown }).__lbMeter; // a fresh process
  vi.resetModules();
  m = await import("@/lib/budget/request-meter");
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

/** A request's scope; `gate` runs a hook inside it, `close` starts its after() callbacks. */
function request(route: string) {
  const scope = { route, isStaticGeneration: false };
  const mine: (() => unknown)[] = [];
  return {
    gate(start: ReturnType<Meter["meterStart"]>, uid: string | null) {
      hooks.store = scope;
      m.meterRequest(start, uid);
      hooks.store = undefined;
      mine.push(...hooks.afters.splice(0));
    },
    close() {
      for (const t of mine.splice(0)) running.push(t());
    },
  };
}
/** Every row the meter holds, written or pending, after the trailing flush has had its minute. */
async function rows(): Promise<{ route: string; cpuUs: number }[]> {
  await vi.advanceTimersByTimeAsync(120_000);
  await Promise.all(running);
  return [...hooks.written, ...m.appMeter.rows()];
}
const sum = (rs: { cpuUs: number }[]) => rs.reduce((s, r) => s + r.cpuUs, 0);
const of = (rs: { route: string; cpuUs: number }[], route: string) => sum(rs.filter((r) => r.route === route));

describe("request-meter's CPU booking (lane 70987)", () => {
  it("70987-1: the top-up never counts a microsecond a request's own record also counts (request-meter.ts:46-47)", async () => {
    // Shrunk from seed 70987, case 2 (tests/lane70987-props.test.ts).
    hooks.cpu = 746; // the cold start
    const cron = request("/api/cron/health");
    cron.gate(m.meterStart(), null); // (boot) = 746
    cron.close();
    const np = request("/api/now-playing");
    const npStart = m.meterStart(); // require-user.ts:22, then `await auth()`
    hooks.cpu += 1; // 746 -> 747, inside /api/now-playing's window
    const other = request("/api/search/library");
    other.gate(m.meterStart(), "u1");
    other.close(); // its finish tops the rows up to 747: /api/now-playing is not in flight yet
    np.gate(npStart, null); // require-user.ts:24, after auth()
    np.close(); // its record: 747 - 746 = 1
    const rs = await rows();
    expect(of(rs, "/api/now-playing")).toBe(1);
    // No request overlaps another, so the rows hold exactly the process's 747.
    expect({ unattributed: of(rs, "(unattributed)"), total: sum(rs) }).toEqual({ unattributed: 0, total: 747 });
  });

  it("70987-2: (boot) holds the CPU before the first metered request's hook (request-meter.ts:11, :16-17)", async () => {
    // Shrunk from seed 70987, case 17 (tests/lane70987-props.test.ts).
    hooks.cpu = 93;
    const home = request("/home");
    const homeStart = m.meterStart(); // the process's first hook, then `await auth()`
    hooks.cpu += 1; // 93 -> 94
    const cron = request("/api/cron/health");
    cron.gate(m.meterStart(), null); // registers first: (boot) is recorded here
    home.gate(homeStart, "u2");
    home.close(); // its record: 94 - 93 = 1
    cron.close();
    const rs = await rows();
    expect(of(rs, "/home")).toBe(1);
    expect({ boot: of(rs, "(boot)"), total: sum(rs) }).toEqual({ boot: 93, total: 94 });
  });

  it("control: with the gate before the other request's finish, the rows hold the process's CPU exactly", async () => {
    hooks.cpu = 746;
    const cron = request("/api/cron/health");
    cron.gate(m.meterStart(), null);
    cron.close();
    const np = request("/api/now-playing");
    const npStart = m.meterStart();
    hooks.cpu += 1;
    np.gate(npStart, null); // registered before anything else finishes
    const other = request("/api/search/library");
    other.gate(m.meterStart(), "u1");
    other.close();
    np.close();
    const rs = await rows();
    expect({ np: of(rs, "/api/now-playing"), unattributed: of(rs, "(unattributed)"), total: sum(rs) }).toEqual({ np: 1, unattributed: 0, total: 747 });
  });

  it("71034: a reading whose auth() threw stops holding the top-up back (request-meter.ts:46 'never hold less than the process spent')", async () => {
    const { requireUser } = await import("@/lib/require-user"); // the same fresh module registry as `m`
    hooks.cpu = 100;
    const cron = request("/api/cron/health");
    cron.gate(m.meterStart(), null); // (boot) = 100
    cron.close();
    await expect(requireUser()).rejects.toThrow("auth() threw"); // its reading, 100, never reaches meterRequest
    hooks.cpu += 5; // 100 -> 105: no metered request's window
    const other = request("/api/search/library");
    other.gate(m.meterStart(), "u1");
    other.close(); // tops the rows up to the process's 105
    const rs = await rows();
    expect({ unattributed: of(rs, "(unattributed)"), total: sum(rs) }).toEqual({ unattributed: 5, total: 105 });
  });
});
