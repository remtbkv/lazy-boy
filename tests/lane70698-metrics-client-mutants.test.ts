// Lane 70698 (hand-mutant pass over src/lib/metrics-client.ts since lane 70176): known answers for
// rules of the beacon that no test held at 72f19df1. Each block names the mutant it kills.
//
// - flush()'s single-event drop takes only the event that is over the cap (mutant C02, halving
//   stopped at two events, drops its neighbour with it) and measures that event in UTF-8 bytes
//   (mutant C06, code units, sends a body the route refuses);
// - the session id is memoized, so with sessionStorage blocked every beacon of the tab still
//   carries one id (mutant C09, the memo's early return deleted, mints one per body);
// - the buffer flushes when the document is hidden, without a pagehide (mutants C13, C14).
//
// Real: metrics-client.ts. Stubbed as in tests/lane70671-metrics-client-byte-split.test.ts:
// web-vitals, window/document listeners, the PerformanceObserver, fetch (navigator.sendBeacon is
// absent in Node, so the client takes its keepalive fetch path and the body is a string), and
// setTimeout (faked, so the 10 s flush never fires into another test). No browser, no network.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  sent: [] as string[],
  listeners: new Map<string, ((e?: unknown) => void)[]>(),
  visibility: "visible",
}));

vi.mock("web-vitals", () => ({ onCLS() {}, onFCP() {}, onINP() {}, onLCP() {}, onTTFB() {} }));

const CAP = 16 * 1024;
const bytes = (s: string) => new TextEncoder().encode(s).length;
type Body = { session: string; events: { page: string; event: string; meta?: string }[] };
const parsed = () => state.sent.map((b) => JSON.parse(b) as Body);
const crumbs = () => parsed().flatMap((b) => b.events.filter((e) => e.event === "crumb"));

const on = (t: string, fn: (e?: unknown) => void) =>
  state.listeners.set(t, [...(state.listeners.get(t) ?? []), fn]);
const fire = (t: string) => {
  for (const fn of state.listeners.get(t) ?? []) fn({});
};

function storage() {
  const m = new Map<string, string>();
  return {
    getItem: (k: string) => m.get(k) ?? null,
    setItem: (k: string, v: string) => void m.set(k, v),
    removeItem: (k: string) => void m.delete(k),
  };
}

async function startClient() {
  vi.resetModules(); // the collector's started flag, buffer and session memo are module state
  const client = await import("@/lib/metrics-client");
  client.startMetrics();
  return client;
}

beforeEach(() => {
  state.sent = [];
  state.listeners = new Map();
  state.visibility = "visible";
  vi.useFakeTimers({ toFake: ["setTimeout"] });
  vi.stubGlobal("fetch", async (_u: string, init: { body: string }) => {
    state.sent.push(init.body);
    return new Response(null, { status: 204 });
  });
  vi.stubGlobal("window", { addEventListener: on });
  vi.stubGlobal("document", {
    get visibilityState() {
      return state.visibility;
    },
    addEventListener: on,
  });
  vi.stubGlobal("PerformanceObserver", class { observe() {} });
  vi.stubGlobal("sessionStorage", storage());
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("lane 70698: flush()'s single-event drop (metrics-client.ts:136, :143)", () => {
  // Every event carries the current page, so the oversize event here is one with an uncut event
  // name (:141 names "an uncut page path or event name"), between ordinary events on /ok. The
  // page-path form needs the loaded page's vitals filed under a long path after a soft navigation,
  // which interleaves them the same way.
  it("C02: an event alone over the cap is dropped alone; the pageview before it and the 48 events after it are sent", async () => {
    const client = await startClient();
    client.setPage("/ok"); // pageview
    client.recordAppEvent("x".repeat(20_000)); // one event over the cap
    for (let i = 0; i < 48; i++) client.recordAppEvent("crumb", `n=${i}`); // the 50th event flushes
    const all = parsed().flatMap((b) => b.events);
    const got = crumbs().map((e) => e.meta?.split("|")[1]);
    console.log(`lane70698 C02: ${state.sent.length} bodies, events ${all.length}, pageviews ${all.filter((e) => e.event === "pageview").length}, crumbs ${got.length}`);
    expect(state.sent.map(bytes).filter((n) => n > CAP)).toEqual([]);
    expect(all.filter((e) => e.event === "pageview").map((e) => e.page)).toEqual(["/ok"]);
    expect(got).toEqual(Array.from({ length: 48 }, (_, i) => `n=${i}`));
  });

  it("C06: an event over the cap in UTF-8 bytes but not in code units (a 6,000-character Japanese name) is never sent", async () => {
    const client = await startClient();
    client.setPage("/ok");
    client.recordAppEvent("再".repeat(6_000)); // 18,000 bytes, 6,000 code units
    for (let i = 0; i < 48; i++) client.recordAppEvent("crumb", `n=${i}`);
    console.log(`lane70698 C06: body bytes ${JSON.stringify(state.sent.map(bytes))}`);
    expect(state.sent.map(bytes).filter((n) => n > CAP)).toEqual([]);
    expect(crumbs()).toHaveLength(48);
  });
});

describe("lane 70698: one session id per tab even when sessionStorage is blocked (metrics-client.ts:82-94)", () => {
  it("C09: with sessionStorage throwing, every beacon of the tab carries the same in-memory id", async () => {
    vi.stubGlobal("sessionStorage", {
      getItem() {
        throw new Error("SecurityError");
      },
      setItem() {
        throw new Error("SecurityError");
      },
    });
    const client = await startClient();
    client.setPage("/home");
    for (let i = 0; i < 60; i++) client.recordAppEvent("crumb", `n=${i}`); // one batch of 50
    fire("pagehide"); // the rest
    const sessions = parsed().map((b) => b.session);
    console.log(`lane70698 C09: sessions ${JSON.stringify(sessions)}`);
    expect(sessions.length).toBeGreaterThan(1);
    expect(new Set(sessions).size).toBe(1);
    expect(sessions[0]).not.toBe("");
  });

  it("control: with sessionStorage working, the id is the stored one", async () => {
    const client = await startClient();
    client.setPage("/home");
    fire("pagehide");
    const stored = (globalThis.sessionStorage as unknown as ReturnType<typeof storage>).getItem("lb:metrics-session");
    expect(parsed().map((b) => b.session)).toEqual([stored]);
  });
});

describe("lane 70698: the buffer flushes on hide, without a pagehide (metrics-client.ts:308-310)", () => {
  it("C13/C14: a tab switched away sends what it buffered", async () => {
    const client = await startClient();
    client.setPage("/home");
    client.recordAppEvent("crumb", "before-hide");
    state.visibility = "hidden";
    fire("visibilitychange");
    console.log(`lane70698 hide: ${state.sent.length} bodies`);
    expect(crumbs().map((e) => e.meta?.split("|")[1])).toEqual(["before-hide"]);
  });

  it("control: becoming visible sends nothing", async () => {
    const client = await startClient();
    client.setPage("/home");
    client.recordAppEvent("crumb", "while-visible");
    state.visibility = "visible";
    fire("visibilitychange");
    expect(state.sent).toEqual([]);
  });
});
