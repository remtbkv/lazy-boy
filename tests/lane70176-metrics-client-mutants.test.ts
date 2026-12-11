// Lane 70176 (hand-mutant pass over src/lib/metrics-client.ts): known answers for the browser
// beacon that /usage reads. Each block pins one rule a surviving mutant broke: the flush by
// fullness, the session field, the vitals filed against the LOADED view, the keepalive fallback
// when sendBeacon refuses, the per-view error cap, the 10 s expiry of a pending click, the
// visible-time reset on pagehide and on a soft navigation, and marks timed from the view's
// arrival. Each has a control.
//
// Real: metrics-client.ts. Stubbed: web-vitals (callbacks captured), the PerformanceObserver
// (callback captured), performance.now, document/window listeners, sessionStorage, Blob (so a
// beacon body reads synchronously), navigator.sendBeacon, fetch, and setTimeout (faked, so the
// one-shot 10 s flush never fires into another test). No browser, no network.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  beacons: [] as { session: string; events: Ev[] }[],
  fetches: [] as { url: string; init: { method?: string; body?: string; keepalive?: boolean } }[],
  accept: true,
  now: 1000,
  vitals: {} as Record<string, (m: { value: number }) => void>,
  observer: null as null | ((list: { getEntries: () => { name: string; startTime: number }[] }) => void),
  listeners: new Map<string, ((e?: unknown) => void)[]>(),
  visibility: "visible",
}));
type Ev = { page: string; event: string; value?: number; meta?: string; at?: number };

vi.mock("web-vitals", () => ({
  onCLS: (cb: (m: { value: number }) => void) => void (state.vitals.cls = cb),
  onFCP: (cb: (m: { value: number }) => void) => void (state.vitals.fcp = cb),
  onINP: (cb: (m: { value: number }) => void) => void (state.vitals.inp = cb),
  onLCP: (cb: (m: { value: number }) => void) => void (state.vitals.lcp = cb),
  onTTFB: (cb: (m: { value: number }) => void) => void (state.vitals.ttfb = cb),
}));

function storage() {
  const m = new Map<string, string>();
  return {
    getItem: (k: string) => m.get(k) ?? null,
    setItem: (k: string, v: string) => void m.set(k, v),
    removeItem: (k: string) => void m.delete(k),
  };
}

const on = (t: string, fn: (e?: unknown) => void) =>
  state.listeners.set(t, [...(state.listeners.get(t) ?? []), fn]);
const fire = (t: string, e: unknown = {}) => {
  for (const fn of state.listeners.get(t) ?? []) fn(e);
};
const events = () => state.beacons.flatMap((b) => b.events);
const pvOf = (e: Ev | undefined) => (e?.meta ?? "").split("|")[0];

let session: ReturnType<typeof storage>;
beforeEach(() => {
  state.beacons = [];
  state.fetches = [];
  state.accept = true;
  state.now = 1000;
  state.vitals = {};
  state.observer = null;
  state.listeners = new Map();
  state.visibility = "visible";
  session = storage();
  vi.resetModules(); // the collector's `started` flag, buffer and view state are module state
  vi.useFakeTimers({ toFake: ["setTimeout"] });
  vi.stubGlobal("performance", { now: () => state.now });
  vi.stubGlobal("document", {
    get visibilityState() {
      return state.visibility;
    },
    addEventListener: on,
  });
  vi.stubGlobal("window", { addEventListener: on });
  vi.stubGlobal(
    "PerformanceObserver",
    class {
      constructor(cb: typeof state.observer) {
        state.observer = cb;
      }
      observe() {}
    },
  );
  vi.stubGlobal("sessionStorage", session);
  vi.stubGlobal("location", { origin: "https://app.test" });
  vi.stubGlobal(
    "Blob",
    class {
      s: string;
      constructor(parts: string[]) {
        this.s = parts.join("");
      }
    },
  );
  vi.stubGlobal("navigator", {
    sendBeacon: (_u: string, b: { s: string }) => {
      if (state.accept) state.beacons.push(JSON.parse(b.s));
      return state.accept;
    },
  });
  vi.stubGlobal("fetch", (url: string, init: { body?: string }) => {
    state.fetches.push({ url, init });
    return Promise.resolve(new Response(null, { status: 204 }));
  });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

async function collector() {
  const m = await import("@/lib/metrics-client");
  m.startMetrics();
  return m;
}

describe("lane 70176: metrics-client batching and session field", () => {
  it("the 50th buffered event sends one beacon of 50 at once, without waiting for pagehide", async () => {
    const m = await collector();
    m.setPage("/home"); // pageview = event 1
    for (let i = 0; i < 48; i++) m.recordAppEvent("np-change", `seq=${i}`, i);
    expect(state.beacons).toHaveLength(0); // control: 49 events wait
    m.recordAppEvent("np-change", "seq=48", 48);
    console.log(`lane70176 fullness: beacons=${state.beacons.length} sizes=${state.beacons.map((b) => b.events.length)}`);
    expect(state.beacons.map((b) => b.events.length)).toEqual([50]);
  });

  it("every beacon of a tab carries one non-empty session id, the one in sessionStorage, and a reload keeps it", async () => {
    const m = await collector();
    m.setPage("/home");
    fire("pagehide");
    m.recordAppEvent("handoff", "played");
    fire("pagehide");
    const ids = state.beacons.map((b) => b.session);
    expect(ids).toHaveLength(2);
    expect(ids[0]).toMatch(/^[0-9a-f-]{36}$/);
    expect(ids[1]).toBe(ids[0]);
    expect(session.getItem("lb:metrics-session")).toBe(ids[0]);
    // A reload: fresh module state, the tab's sessionStorage kept (scripts/np-latency.mjs:55-56
    // reads "a reload keeps the tab's session id").
    vi.resetModules();
    const again = await collector();
    again.setPage("/home");
    fire("pagehide");
    console.log(`lane70176 session ids: ${state.beacons.map((b) => b.session).join(" ")}`);
    expect(state.beacons.at(-1)?.session).toBe(ids[0]);
  });

  it("a beacon sendBeacon refuses goes out once by keepalive fetch, with the same body", async () => {
    const m = await collector();
    m.setPage("/home");
    state.accept = false;
    fire("pagehide");
    expect(state.fetches).toHaveLength(1);
    expect(state.fetches[0].url).toBe("/api/metrics");
    expect(state.fetches[0].init.method).toBe("POST");
    expect(state.fetches[0].init.keepalive).toBe(true);
    const body = JSON.parse(state.fetches[0].init.body ?? "{}") as { events: Ev[] };
    expect(body.events.map((e) => e.event)).toEqual(["pageview", "visit-ms"]);
  });

  it("control: an accepted beacon sends no fetch", async () => {
    const m = await collector();
    m.setPage("/home");
    fire("pagehide");
    expect(state.beacons).toHaveLength(1);
    expect(state.fetches).toHaveLength(0);
  });
});

describe("lane 70176: rows are filed against the view that earned them", () => {
  it("LCP that resolves after a soft navigation is filed under the loaded page and the loaded view", async () => {
    const m = await collector();
    m.setPage("/home");
    state.now = 4000;
    m.setPage("/playlists/abcdefghijklmnopqrstuv");
    state.vitals.lcp({ value: 1234 });
    fire("pagehide");
    const homeView = events().find((e) => e.event === "pageview" && e.page === "/home");
    const lcp = events().find((e) => e.event === "lcp");
    console.log(`lane70176 lcp row: ${JSON.stringify(lcp)} home view ${pvOf(homeView)}`);
    expect(lcp?.page).toBe("/home");
    expect(lcp?.value).toBe(1234);
    expect(pvOf(lcp)).toBe(pvOf(homeView));
    // control: a row of the current view is filed under the current page and view
    const plView = events().find((e) => e.event === "pageview" && e.page === "/playlists/[id]");
    expect(pvOf(plView)).not.toBe(pvOf(homeView));
  });

  it("the left view's visit-ms is filed under the left page and view, and the next view's excludes it", async () => {
    const m = await collector();
    m.setPage("/home");
    state.now = 4000;
    m.setPage("/friends");
    state.now = 6000;
    fire("pagehide");
    const visits = events().filter((e) => e.event === "visit-ms");
    const views = events().filter((e) => e.event === "pageview");
    console.log(`lane70176 visits: ${JSON.stringify(visits.map((v) => [v.page, v.value]))}`);
    expect(visits.map((v) => [v.page, v.value])).toEqual([
      ["/home", 3000],
      ["/friends", 2000],
    ]);
    expect(pvOf(visits[0])).toBe(pvOf(views[0]));
    expect(pvOf(visits[1])).toBe(pvOf(views[1]));
  });

  it("a page restored from the back-forward cache reports only its new stint at the next pagehide", async () => {
    const m = await collector();
    m.setPage("/home");
    state.now = 4000;
    state.visibility = "hidden";
    fire("pagehide"); // stint 1: 3000 ms
    state.now = 10_000;
    state.visibility = "visible";
    fire("visibilitychange"); // restored
    state.now = 12_000;
    fire("pagehide"); // stint 2: 2000 ms
    const visits = events().filter((e) => e.event === "visit-ms").map((e) => e.value);
    console.log(`lane70176 bfcache visits: ${JSON.stringify(visits)}`);
    expect(visits).toEqual([3000, 2000]);
  });

  it("a mark is timed from the soft navigation's arrival; one made a hair before it reads 0", async () => {
    const m = await collector();
    m.setPage("/home");
    state.now = 5000;
    m.setPage("/playlists");
    state.observer?.({
      getEntries: () => [
        { name: "lb:playlists-rendered", startTime: 5300 },
        { name: "lb:early", startTime: 4990 },
        { name: "not-ours", startTime: 5100 },
      ],
    });
    fire("pagehide");
    const marks = events().filter((e) => ["playlists-rendered", "early", "not-ours"].includes(e.event));
    console.log(`lane70176 marks: ${JSON.stringify(marks.map((e) => [e.event, e.value]))}`);
    expect(marks.map((e) => [e.event, e.value])).toEqual([
      ["playlists-rendered", 300],
      ["early", 0],
    ]);
  });
});

describe("lane 70176: error cap and pending click", () => {
  it("five js-errors per view, and a fresh five on the next view", async () => {
    const m = await collector();
    m.setPage("/home");
    for (let i = 0; i < 7; i++) fire("error", { message: `boom ${i}` });
    m.setPage("/friends");
    fire("error", { message: "on friends" });
    fire("pagehide");
    const errs = events().filter((e) => e.event === "js-error");
    console.log(`lane70176 errors: ${JSON.stringify(errs.map((e) => [e.page, e.meta?.split("|")[1]]))}`);
    expect(errs.filter((e) => e.page === "/home")).toHaveLength(5);
    expect(errs.filter((e) => e.page === "/friends").map((e) => e.meta?.split("|")[1])).toEqual(["on friends"]);
  });

  const click = (pathname: string) =>
    fire("click", {
      defaultPrevented: false,
      button: 0,
      target: { closest: () => ({ target: "", origin: "https://app.test", pathname }) },
    });

  it("a click older than 10 s claims no arrival; a recent one is the arrival's nav-ms", async () => {
    const m = await collector();
    m.setPage("/home");
    state.now = 2000;
    click("/playlists");
    state.now = 17_000; // 15 s later: that click never landed
    m.setPage("/playlists");
    expect(events().filter((e) => e.event === "nav-ms")).toHaveLength(0);
    // control: a click that lands 300 ms later
    state.now = 20_000;
    click("/home");
    state.now = 20_300;
    m.setPage("/home");
    fire("pagehide");
    const navs = events().filter((e) => e.event === "nav-ms");
    console.log(`lane70176 nav-ms: ${JSON.stringify(navs.map((e) => [e.page, e.value]))}`);
    expect(navs.map((e) => [e.page, e.value])).toEqual([["/playlists", 300]]);
  });
});
