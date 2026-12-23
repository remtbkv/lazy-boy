// Lane 71232 (hand mutants M5 and M7 over src/lib/budget/request-meter.ts at 8164c53b): the
// `starting` set's expiry, request-meter.ts:219 `if (at - s.at > MAX_FUNCTION_MS)
// shared.starting.delete(s);`, which no test reached. Its comment, :48-53: "A reading leaves the
// set when its request is metered, when its gate releases it (auth() threw: no record will hold
// it), or once older than a function may run." MAX_FUNCTION_MS is 300,000 (:87).
// M5 (the reading never expires) keeps a reading whose function was cut off inside auth() --
// neither meterRequest nor meterRelease ran -- holding the top-up back for the life of the
// process, so the rows hold less than the process spent (:46 "the rows never hold less than the
// process spent"). M7 (expiry after 1 s) drops a request still awaiting auth() at 2 s, and its
// own record then counts CPU the top-up already counted (findings 70987-1, lane 71034).
// Same harness as tests/lane70987-meter-findings.test.ts: process CPU a scripted counter in
// microseconds, performance.now() a scripted clock, Next's request scope and after() stand-ins,
// the flush a recorder. No store, no fetch, no Spotify.
// Landed by lane 71262 for finding 71232-1 (the expiry at :219 was unpinned; M5 and M7 passed every test).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const hooks = vi.hoisted(() => ({
  store: undefined as undefined | { route: string; isStaticGeneration: boolean },
  afters: [] as (() => unknown)[],
  cpu: 0,
  perf: 0,
  written: [] as { route: string; cpuUs: number }[],
  auth: undefined as undefined | (() => Promise<unknown>),
}));

vi.mock("@/lib/auth", () => ({
  auth: async () => {
    if (hooks.auth) return hooks.auth();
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
  vi.useFakeTimers({ now: Date.UTC(2026, 11, 17, 12) });
  hooks.store = undefined;
  hooks.afters.length = 0;
  hooks.written.length = 0;
  hooks.auth = undefined;
  hooks.perf = 0;
  running.length = 0;
  vi.spyOn(process, "cpuUsage").mockImplementation((() => ({ user: hooks.cpu, system: 0 })) as typeof process.cpuUsage);
  vi.spyOn(performance, "now").mockImplementation(() => hooks.perf);
  delete (globalThis as unknown as { __lbMeter?: unknown }).__lbMeter; // a fresh process
  vi.resetModules();
  m = await import("@/lib/budget/request-meter");
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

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
async function rows(): Promise<{ route: string; cpuUs: number }[]> {
  await vi.advanceTimersByTimeAsync(120_000);
  await Promise.all(running);
  return [...hooks.written, ...m.appMeter.rows()];
}
const sum = (rs: { cpuUs: number }[]) => rs.reduce((s, r) => s + r.cpuUs, 0);
const of = (rs: { route: string; cpuUs: number }[], route: string) => sum(rs.filter((r) => r.route === route));

describe("request-meter's `starting` expiry (lane 71232, request-meter.ts:219)", () => {
  it("M5: a reading never metered nor released stops holding the top-up back once older than a function may run", async () => {
    hooks.cpu = 100;
    const cron = request("/api/cron/health");
    cron.gate(m.meterStart(), null); // (boot) = 100
    cron.close();
    m.meterStart(); // a gated request's hook at perf 0; its function is cut off inside auth()
    hooks.cpu = 110;
    hooks.perf = 300_001; // past MAX_FUNCTION_MS
    const other = request("/api/search/library");
    other.gate(m.meterStart(), "u1");
    other.close(); // tops the rows up to the process's 110
    const rs = await rows();
    expect({ unattributed: of(rs, "(unattributed)"), total: sum(rs) }).toEqual({ unattributed: 10, total: 110 });
  });

  it("M7: a reading 2 s into auth() still holds the top-up back (well inside 300 s)", async () => {
    const { requireUser } = await import("@/lib/require-user");
    hooks.cpu = 100;
    const cron = request("/api/cron/health");
    cron.gate(m.meterStart(), null); // (boot) = 100
    cron.close();
    let resolve!: (v: unknown) => void;
    hooks.auth = () => new Promise((r) => (resolve = r));
    const pending = requireUser(); // its reading at cpu 100, perf 0
    hooks.cpu = 103;
    hooks.perf = 2_000;
    const other = request("/api/search/library");
    other.gate(m.meterStart(), "u1");
    other.close(); // must not top the rows up past 100
    hooks.store = { route: "/api/now-playing", isStaticGeneration: false };
    resolve(null); // no session: metered under "-"
    await pending;
    hooks.store = undefined;
    for (const t of hooks.afters.splice(0)) running.push(t()); // its record: 103 - 100 = 3
    const rs = await rows();
    expect(of(rs, "/api/now-playing")).toBe(3);
    expect({ unattributed: of(rs, "(unattributed)"), total: sum(rs) }).toEqual({ unattributed: 0, total: 103 });
  });
});
