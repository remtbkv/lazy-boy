// Lane 71614, finding 70952-5: after discardMetrics() the collector records and sends nothing until
// the next setPage().
//
// discardMetrics (metrics-client.ts:218-227 at f0116285) promises, of the hide that follows, "With
// `page` cleared that pagehide records no visit row either, so it sends nothing" (:222-223), and
// user-storage.ts:147-148 says the reload's pagehide must not send the previous user's rows with the
// new user's cookie. At f0116285 record() still buffered whatever arrived after the discard: a
// breadcrumb went out at pagehide under page "" with the discarded view's id, and on
// leaveForAnotherUser's reload the loaded view's CLS, which web-vitals 6.1.0 reports on the first hide
// of a tab (onCLS.js `report(true)` on hidden; bindReporter.js reports when `prevValue === undefined`)
// and which arrives after pagehide (the unload order is pagehide THEN visibilitychange), went out on
// that hide. Decided (lane 71590, Q102): drop everything observed while no view is on screen.
//
// The "replay" rows are lane 70952's shrunk P9 sittings of its seeded simulation (seed and sitting in
// each name); its strict model sends nothing for them. Rows written as `<page> <event> [value] v<k>`,
// where v<k> is the k-th view id the stubbed Math.random gives (v0 is the loaded view).
//
// Real: metrics-client.ts. Stubbed (no test DOM): web-vitals, window/document listeners, the
// PerformanceObserver, performance.now (a test clock), Math.random (view ids), setTimeout (fired by
// the test clock), navigator without sendBeacon (so bodies go through the stubbed fetch as strings).
// No network.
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
const setVisibility = (v: "visible" | "hidden") => {
  S.visibility = v;
  fire("visibilitychange");
};
const vital = (name: string, value: number) => (globalThis as unknown as { __simVitals: Record<string, (m: { value: number }) => void> }).__simVitals[name]({ value });
/** The harness's "leave": pagehide, then the hide that follows it. */
const leave = () => {
  fire("pagehide");
  setVisibility("hidden");
};

async function loadClient() {
  vi.resetModules(); // the collector's started flag, buffer and view state are module state
  (globalThis as unknown as { __simVitals: Record<string, unknown> }).__simVitals = {};
  return import("@/lib/metrics-client");
}
async function startClient(path: string) {
  const client = await loadClient();
  client.setPage(path); // the collector's order: setPage, then startMetrics (metrics-collector.tsx)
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

describe("lane 71614 replay: lane 70952's shrunk P9 sittings, against its strict model", () => {
  it("70952-5 (P9, seed 70952 #3): a breadcrumb recorded after the discard is not sent at pagehide", async () => {
    S.now = 1132;
    const client = await startClient("/usage");
    client.discardMetrics();
    client.recordAppEvent("a");
    leave();
    expect(rows()).toEqual([]);
  });

  it("70952-5 (P9, seed 4242 #5): 62 breadcrumbs after the discard do not trip the 50-event flush", async () => {
    S.now = 1593;
    const client = await startClient("/playlists/2MWkFb2FRsZNNCaqKbweph");
    client.discardMetrics();
    for (let i = 0; i < 62; i++) client.recordAppEvent("np-change", `b${i}:`);
    expect(rows()).toEqual([]);
  });
});

describe("lane 71614 known answers: discardMetrics until the next setPage", () => {
  it("70952-5: a CLS that web-vitals reports on the hide after the reload's pagehide is dropped", async () => {
    const client = await startClient("/home");
    client.recordAppEvent("handoff", "id=abc|pred=def");
    client.discardMetrics(); // leaveForAnotherUser, then location.reload()
    fire("pagehide"); // the unload order is pagehide THEN visibilitychange
    S.visibility = "hidden";
    vital("cls", 0); // web-vitals' capture-phase window listener runs before the collector's
    fire("visibilitychange");
    expect(S.sent).toEqual([]);
  });

  it("control: a setPage after the discard opens a view that records as before", async () => {
    const client = await startClient("/home");
    client.discardMetrics();
    client.setPage("/usage");
    client.recordAppEvent("a");
    vital("cls", 0.25);
    S.now = 3000;
    leave();
    expect(rows()).toEqual(["/usage pageview v1", "/usage a v1", "/home cls 0.25 v0", "/usage visit-ms 2000 v1"]);
  });

  it("control: a breadcrumb before the collector starts is buffered as before and sent with the first flush", async () => {
    const client = await loadClient();
    client.recordAppEvent("early"); // a page's mount effect runs before the (app) layout's collector
    client.setPage("/home");
    client.startMetrics();
    leave();
    expect(events().map((e) => `${e.page}|${e.event}|${e.meta}`)).toEqual(["|early|undefined", "/home|pageview|pv:" + randomAt(0).toString(36).slice(2, 10), "/home|visit-ms|pv:" + randomAt(0).toString(36).slice(2, 10)]);
  });
});
