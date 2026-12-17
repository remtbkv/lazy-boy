// Lane 71370, finding 71311-1: a second setPage() on the route already on screen opens no new view.
//
// metrics-client.ts:233-238 at 73d5cfe1 returns early when the route has not changed:
// `if (next === page) { ... pendingNav = null; return; }`. No test called setPage twice with the
// same route, so lane 71311's mutant M18 (that `return;` dropped) passed every test. Under it the
// second call runs :240-265: a new view id (:242), a visit-ms row for the first id (:246), the mark
// origin moved to the second call's performance.now() (:256), and a second pageview (:265).
// metrics-collector.tsx:13-16 runs `setPage(pathname); startMetrics();` in an effect with no cleanup,
// which React StrictMode runs twice on mount, so every `next dev` load makes exactly this call pair.
// What the case holds: one view, its rows exactly pageview then visit-ms under one pv: id (:9, :32-33,
// :38-44), and a mark keeping its document-relative value on the loaded view (:22-25, :74, :301).
//
// The harness is lane 70985's (tests/lane70985-metrics-client-discard-view-reset.test.ts:23-116),
// trimmed to the helpers used here. Real: metrics-client.ts. Stubbed (no test DOM): web-vitals,
// window/document listeners, the PerformanceObserver, performance.now (a test clock), Math.random
// (view ids), setTimeout, navigator without sendBeacon (so bodies go through the stubbed fetch as
// strings). No network.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("web-vitals", () => {
  const reg = (k: string) => (cb: (m: { value: number }) => void) => {
    (globalThis as unknown as { __simVitals: Record<string, unknown> }).__simVitals[k] = cb;
  };
  return { onTTFB: reg("ttfb"), onFCP: reg("fcp"), onLCP: reg("lcp"), onINP: reg("inp"), onCLS: reg("cls") };
});

const S = vi.hoisted(() => ({
  now: 0,
  rand: 0,
  sent: [] as string[],
  timers: [] as { fn: () => void; at: number }[],
  listeners: new Map<string, ((e?: unknown) => void)[]>(),
  visibility: "visible",
  observer: null as null | ((list: { getEntries(): { name: string; startTime: number }[] }) => void),
}));
type Ev = { page: string; event: string; value?: number; meta?: string };
const randomAt = (k: number) => (0.123456789 + k * 0.6180339887) % 1;
const viewName = new Map(Array.from({ length: 20 }, (_, k) => [randomAt(k).toString(36).slice(2, 10), `v${k}`]));
const events = () => S.sent.flatMap((b) => (JSON.parse(b) as { events: Ev[] }).events);
const pvOf = (e?: Ev) => e?.meta?.slice(3, 11);
const rows = () => events().map((e) => `${e.page} ${e.event}${e.value === undefined ? "" : ` ${e.value}`} ${viewName.get(pvOf(e) ?? "") ?? e.meta}`);
const on = (t: string, fn: (e?: unknown) => void) => S.listeners.set(t, [...(S.listeners.get(t) ?? []), fn]);
const fire = (t: string, e: unknown = {}) => {
  for (const fn of S.listeners.get(t) ?? []) fn(e);
};
const mark = (name: string, startTime: number) => S.observer?.({ getEntries: () => [{ name, startTime }] });

/** One StrictMode mount of metrics-collector.tsx:13-16: its effect runs twice with the same pathname. */
async function strictModeMount(path: string) {
  vi.resetModules(); // the collector's started flag, buffer and view state are module state
  (globalThis as unknown as { __simVitals: Record<string, unknown> }).__simVitals = {};
  const client = await import("@/lib/metrics-client");
  client.setPage(path);
  client.startMetrics();
  client.setPage(path); // StrictMode's second run of the same effect, same commit, same clock
  client.startMetrics();
  return client;
}

beforeEach(() => {
  S.now = 1000;
  S.rand = 0;
  S.sent = [];
  S.timers = [];
  S.listeners = new Map();
  S.visibility = "visible";
  S.observer = null;
  vi.stubGlobal("window", { addEventListener: on });
  vi.stubGlobal("document", {
    get visibilityState() {
      return S.visibility;
    },
    addEventListener: on,
  });
  vi.stubGlobal("navigator", {});
  vi.stubGlobal("fetch", async (_u: string, init: { body: string }) => {
    S.sent.push(init.body);
    return { status: 204 };
  });
  vi.stubGlobal(
    "PerformanceObserver",
    class {
      constructor(cb: typeof S.observer) {
        S.observer = cb;
      }
      observe() {}
    },
  );
  vi.stubGlobal("performance", { now: () => S.now });
  vi.stubGlobal("setTimeout", (fn: () => void, ms: number) => {
    S.timers.push({ fn, at: S.now + ms });
    return S.timers.length;
  });
  vi.spyOn(Math, "random").mockImplementation(() => randomAt(S.rand++));
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("lane 71370 (finding 71311-1): setPage twice with the same route", () => {
  it('beacons exactly ["pageview", "visit-ms"] under one pv: id', async () => {
    await strictModeMount("/home");
    expect(S.rand).toBe(1); // one view id drawn: the second call opened no view
    S.now = 3000; // visible since startMetrics at 1000
    fire("pagehide");
    const ev = events();
    expect(ev.map((e) => e.event)).toEqual(["pageview", "visit-ms"]);
    expect(new Set(ev.map((e) => pvOf(e))).size).toBe(1);
    expect(rows()).toEqual(["/home pageview v0", "/home visit-ms 2000 v0"]);
  });

  it("an lb: mark made before the second call keeps its document-relative value on the loaded view", async () => {
    await strictModeMount("/home");
    // Made at 500 ms, during the first render, before either effect run. A real PerformanceObserver
    // delivers it (`buffered: true`, :303) in a later task, after both runs of the effect.
    mark("lb:data-rendered", 500);
    fire("pagehide");
    expect(rows().filter((r) => r.includes("data-rendered"))).toEqual(["/home data-rendered 500 v0"]);
  });
});
