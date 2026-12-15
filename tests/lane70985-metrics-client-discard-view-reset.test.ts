// Lane 70985, findings 70952-1 to 70952-4: a setPage() after discardMetrics() opens a full new view.
//
// discardMetrics clears `page` (and the buffer). setPage used to key its first-call branch on
// `from === ""`, so the next setPage after a discard (a soft navigation after clearThisBrowser in the
// same document, e.g. after the signed-out 401) took the branch meant for the FIRST call
// (metrics-client.ts:254-257 at 626ad9ff, `loadPage = next; loadPv = pv;`). The view it opened
// (70952-1) took over the loaded view's vitals, against :10-12 "a soft nav in the meantime must not
// reassign them to a page that never paid for them"; (70952-2) kept the old error budget, against :62
// "per VIEW (reset in setPage)"; (70952-3) timed its marks from the old origin, against :22-24 "value =
// MS SINCE THIS VIEW BEGAN"; and (70952-4) reported visible time from before it began, against :32-33.
// The fix keys the first call on `loadPage`. What discardMetrics sends after it (70952-5) is open and
// not tested here.
//
// The "replay" rows are lane 70952's shrunk sittings of its seeded simulation (seed and sitting in each
// name), each expected list being what that lane's strict model sends for the sitting; the "known
// answers" are stated by hand. Rows written as `<page> <event> [value] v<k>`, where v<k> is the k-th
// view id the stubbed Math.random gives (v0 is the loaded view).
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
const setVisibility = (v: "visible" | "hidden") => {
  S.visibility = v;
  fire("visibilitychange");
};
const vital = (name: string, value: number) => (globalThis as unknown as { __simVitals: Record<string, (m: { value: number }) => void> }).__simVitals[name]({ value });
const mark = (name: string, startTime: number) => S.observer?.({ getEntries: () => [{ name, startTime }] });
/** Move the test clock, firing the timers (the collector's one-shot 10 s flush) that fall due. */
const advance = (ms: number) => {
  const end = S.now + ms;
  for (const t of S.timers.filter((t) => t.at <= end).sort((x, y) => x.at - y.at)) {
    S.timers = S.timers.filter((u) => u !== t);
    S.now = t.at;
    t.fn();
  }
  S.now = end;
};

async function startClient(path: string) {
  vi.resetModules(); // the collector's started flag, buffer and view state are module state
  (globalThis as unknown as { __simVitals: Record<string, unknown> }).__simVitals = {};
  const client = await import("@/lib/metrics-client");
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

describe("lane 70985 replay: lane 70952's shrunk sittings, against its strict model", () => {
  it("70952-1 (P5, seed 70952 #6): a CLS that resolves after discard + setPage stays with the loaded view's id", async () => {
    S.now = 179;
    const client = await startClient("/friends");
    client.discardMetrics();
    client.setPage("/friends");
    vital("cls", 6218);
    advance(10_503); // the 10 s flush
    expect(rows()).toEqual(["/friends pageview v1", "/friends cls 6218 v0"]);
  });

  it("70952-1 (P3, seed 70952 #91): an LCP is not refiled under an oversize post-discard path and dropped with it", async () => {
    S.now = 902;
    const client = await startClient("/usage");
    client.discardMetrics();
    client.setPage("/" + "再".repeat(5848)); // 17,545 bytes: its pageview alone is over the body cap
    vital("lcp", 5507.1);
    setVisibility("hidden");
    expect(rows()).toEqual(["/usage lcp 5507.1 v0"]);
  });

  it("70952-3 (P7, seed 70952 #3): a mark 274 ms before the post-discard arrival reads 0, not ms since the document", async () => {
    S.now = 1132;
    const client = await startClient("/usage");
    client.discardMetrics();
    client.setPage("/playlists/83qyNtsbO8qWJEqxjFavoV");
    mark("lb:data-rendered", S.now - 274);
    fire("pagehide"); // the unload order is pagehide THEN visibilitychange
    setVisibility("hidden");
    expect(rows()).toEqual(["/playlists/[id] pageview v1", "/playlists/[id] data-rendered 0 v1", "/playlists/[id] visit-ms 0 v1"]);
  });

  it("70952-4 (P6, seed 70952 #5): a view on screen for 0 ms after discard + setPage reports visit-ms 0, not the 391 ms before it", async () => {
    S.now = 1975;
    const client = await startClient("/friends");
    advance(391);
    client.discardMetrics();
    client.setPage("/playlists");
    client.setPage("/usage");
    setVisibility("hidden");
    expect(rows()).toEqual(["/playlists pageview v1", "/playlists visit-ms 0 v1", "/usage pageview v2"]);
  });
});

describe("lane 70985 known answers: a setPage after discardMetrics opens a new view", () => {
  it("70952-1: a vital that resolves after discard + setPage stays with the loaded view (page and pv)", async () => {
    const client = await startClient("/home");
    setVisibility("hidden"); // flush: the loaded view's pageview goes out
    setVisibility("visible");
    const loaded = events().find((e) => e.event === "pageview");
    client.discardMetrics();
    client.setPage("/usage");
    vital("cls", 0.25);
    setVisibility("hidden");
    const cls = events().find((e) => e.event === "cls");
    expect({ page: cls?.page, pv: pvOf(cls) }).toEqual({ page: "/home", pv: pvOf(loaded) });
  });

  it("70952-2: the view opened after discard + setPage records its own first error", async () => {
    const client = await startClient("/home");
    for (let i = 0; i < 6; i++) fire("error", { message: `home-${i}` }); // 5 recorded, the cap
    client.discardMetrics();
    client.setPage("/usage");
    fire("error", { message: "usage-0" });
    setVisibility("hidden");
    const errs = events().filter((e) => e.event === "js-error").map((e) => `${e.page} ${e.meta?.split("|")[1]}`);
    expect(errs).toEqual(["/usage usage-0"]);
  });

  it("70952-3: a mark after discard + setPage is timed from that arrival", async () => {
    const client = await startClient("/home");
    S.now = 60_000;
    client.discardMetrics();
    client.setPage("/usage"); // arrives at 60,000 ms
    S.now = 60_300;
    mark("lb:data-rendered", 60_300);
    setVisibility("hidden");
    expect(events().find((e) => e.event === "data-rendered")?.value).toBe(300);
  });

  it("70952-4: the visit-ms of the view opened after discard + setPage is its own visible time", async () => {
    const client = await startClient("/home");
    S.now = 61_000; // /home visible for 60 s
    client.discardMetrics();
    client.setPage("/usage");
    S.now = 63_000; // /usage visible for 2 s
    client.setPage("/friends");
    setVisibility("hidden");
    expect(events().find((e) => e.event === "visit-ms" && e.page === "/usage")?.value).toBe(2000);
  });

  it("control: without a discard, a soft navigation leaves the vitals, budget, marks and visit time as stated", async () => {
    const client = await startClient("/home");
    for (let i = 0; i < 6; i++) fire("error", { message: `home-${i}` });
    S.now = 61_000;
    client.setPage("/usage");
    vital("cls", 0.25);
    fire("error", { message: "usage-0" });
    S.now = 61_300;
    mark("lb:data-rendered", 61_300);
    S.now = 63_000;
    client.setPage("/friends");
    setVisibility("hidden");
    const ev = events();
    const pvHome = pvOf(ev.find((e) => e.event === "pageview" && e.page === "/home"));
    expect(ev.filter((e) => e.event === "js-error").length).toBe(6);
    expect(pvOf(ev.find((e) => e.event === "cls"))).toBe(pvHome);
    expect(ev.find((e) => e.event === "data-rendered")?.value).toBe(300);
    expect(ev.find((e) => e.event === "visit-ms" && e.page === "/usage")?.value).toBe(2000);
  });
});

// Lane 70993, finding 70986-1: the first-ever setPage of a document only sets loadPage and loadPv
// and skips the new-view resets, so the loaded view keeps viewStart 0 (:74 "0 for the loaded view",
// :24-25 "On a hard load the two are the same number"). Lane 70986's first-call row; running the
// resets on the first call too reads data-rendered 500 here, not 1500.
describe("lane 70993 (finding 70986-1): the first-ever setPage of a document", () => {
  it("fixes loadPage and loadPv, opens one view, keeps the document origin and the first view's budget", async () => {
    await startClient("/home");
    expect(S.rand).toBe(1); // one view id drawn: no extra view opened
    vital("lcp", 1234);
    mark("lb:data-rendered", 1500); // viewStart is 0 for the loaded view: ms since the document
    for (let i = 0; i < 7; i++) fire("error", { message: `e${i}` }); // cap 5
    S.now = 3000; // visible since startMetrics at 1000
    fire("pagehide");
    expect(rows()).toEqual([
      "/home pageview v0",
      "/home lcp 1234 v0",
      "/home data-rendered 1500 v0",
      "/home js-error v0",
      "/home js-error v0",
      "/home js-error v0",
      "/home js-error v0",
      "/home js-error v0",
      "/home visit-ms 2000 v0",
    ]);
  });
});
