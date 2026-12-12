// Lane 70671, finding 70661-1: src/lib/metrics-client.ts bounded a beacon batch by count only
// (MAX_BATCH = 50), while /api/metrics answers 413 over 16 KiB in UTF-8 bytes
// (src/app/api/metrics/route.ts MAX_BODY_BYTES = 16 * 1024). With js-error capped at 5 per view and
// reset per soft navigation, a 50-event batch holds 35 js-errors of up to 180 code units each; in
// Japanese that body was 23,251 bytes and the route refused it, losing the batch's pageviews and
// visit times with it (lane 70661's probe). The client now splits a batch until each body is at
// most 16,384 bytes, and drops a single event that alone is over the cap.
//
// Real: metrics-client.ts and the route. Stubbed: web-vitals, window/document listeners, the
// PerformanceObserver, fetch (navigator.sendBeacon is absent in Node, so the client takes its
// keepalive fetch path and the body is a string), setTimeout (faked, so the 10 s flush never fires
// into another test), and the route's auth, db and next/server, as in
// tests/lane70631-metrics-body-bytes.test.ts. No browser, no network, no store.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  afterQueue: [] as (() => unknown)[],
  recorded: [] as unknown[][],
  sent: [] as string[],
  handlers: {} as Record<string, (e: unknown) => void>,
}));

vi.mock("@/lib/auth", () => ({
  auth: async () => ({ user: {}, uid: "aaaaaaaaaaaa", admin: true }),
}));
vi.mock("@/lib/db", () => ({
  recordClientMetrics: async (rows: unknown[]) => {
    state.recorded.push(rows);
  },
}));
vi.mock("next/server", () => ({
  after: (task: () => unknown) => {
    state.afterQueue.push(task);
  },
}));
vi.mock("web-vitals", () => ({ onCLS() {}, onFCP() {}, onINP() {}, onLCP() {}, onTTFB() {} }));

const { POST } = await import("@/app/api/metrics/route");

const CAP = 16 * 1024;
const bytes = (s: string) => new TextEncoder().encode(s).length;

/** Post each captured body to the route; the rows it records across all of them. */
async function postAll(bodies: string[]) {
  state.afterQueue = [];
  state.recorded = [];
  const statuses: number[] = [];
  for (const raw of bodies) {
    const res = await POST(new Request("http://127.0.0.1:3000/api/metrics", { method: "POST", body: raw }));
    statuses.push(res.status);
    for (const t of state.afterQueue.splice(0)) await t();
  }
  const rows = state.recorded.flat() as { event: string }[];
  return { statuses, rows: rows.length, jsErrors: rows.filter((r) => r.event === "js-error").length };
}

async function startClient() {
  vi.resetModules(); // the collector's started flag and buffer are module state
  const client = await import("@/lib/metrics-client");
  client.startMetrics();
  return client;
}

/** The probe's sitting: views of 6 throws each (5 recorded) until the first beacon goes out. */
async function sitting(unit: string) {
  const client = await startClient();
  const message = unit.repeat(200); // the client cuts it to 180 code units
  for (let v = 0; state.sent.length === 0 && v < 20; v++) {
    client.setPage(`/view${v}`);
    for (let k = 0; k < 6; k++) state.handlers.error({ message });
  }
  return state.sent.slice();
}

beforeEach(() => {
  state.sent = [];
  state.handlers = {};
  vi.useFakeTimers({ toFake: ["setTimeout"] });
  vi.stubGlobal("fetch", async (_u: string, init: { body: string }) => {
    state.sent.push(init.body);
    return new Response(null, { status: 204 });
  });
  vi.stubGlobal("window", { addEventListener: (t: string, fn: (e: unknown) => void) => (state.handlers[t] = fn) });
  vi.stubGlobal("document", { visibilityState: "visible", addEventListener() {} });
  vi.stubGlobal("PerformanceObserver", class { observe() {} });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("metrics-client keeps every beacon body within the route's 16 KiB (lane 70671, 70661-1)", () => {
  it("70661-1: 35 Japanese js-errors in a 50-event batch go out in bodies of at most 16,384 bytes, and the route records all 50", async () => {
    const bodies = await sitting("再生できません");
    expect(bodies.length).toBeGreaterThan(0);
    expect(bodies.map(bytes).filter((n) => n > CAP)).toEqual([]);
    const got = await postAll(bodies);
    expect({ rows: got.rows, jsErrors: got.jsErrors, refused: got.statuses.filter((s) => s !== 204) }).toEqual({
      rows: 50,
      jsErrors: 35,
      refused: [],
    });
  });

  it("control: the same sitting in ASCII is one 50-event body under the cap, recorded whole", async () => {
    const bodies = await sitting("x");
    expect(bodies).toHaveLength(1);
    expect(bytes(bodies[0])).toBeLessThanOrEqual(CAP);
    expect(await postAll(bodies)).toEqual({ statuses: [204], rows: 50, jsErrors: 35 });
  });

  it("an event that alone is over the cap (a 20,000-character path) is never sent, and the batch's other events are recorded", async () => {
    const client = await startClient();
    client.setPage("/" + "-".repeat(20_000)); // pageview filed under the long path
    client.setPage("/ok"); // visit-ms for the long path, then /ok's pageview
    for (let i = 0; i < 47; i++) client.recordAppEvent("crumb", `n=${i}`); // the 50th event flushes
    expect(state.sent.length).toBeGreaterThan(0);
    expect(state.sent.map(bytes).filter((n) => n > CAP)).toEqual([]);
    const got = await postAll(state.sent);
    expect({ rows: got.rows, refused: got.statuses.filter((s) => s !== 204) }).toEqual({ rows: 48, refused: [] });
  });
});
