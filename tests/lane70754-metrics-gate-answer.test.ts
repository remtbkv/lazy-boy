// Lane 70754 (hand mutants of /api/metrics after e6a27e61), finding 70754-3: CLAUDE.md lists
// /api/metrics as answering "401/503 from the gate", and route.ts:26 returns the gate's own
// Response, but the route's tests only sign out (401). Replacing it with a bare 401 (mutant U6,
// `return new Response(null, { status: 401 })`) passes every test: the gate's 503 (store
// unavailable, retry-after 5) becomes a 401, and the 401 loses the x-lb-signed-out marker
// (src/lib/user-storage.ts). Each refusal also leaves the body unread and queues no insert.
import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  gate: null as Response | null,
  afterQueue: [] as (() => unknown)[],
  recorded: [] as unknown[][],
}));

vi.mock("@/lib/require-user", () => ({
  requireRouteUser: async () => state.gate ?? { uid: "aaaaaaaaaaaa", admin: true },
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

const { POST } = await import("@/app/api/metrics/route");
const { SIGNED_OUT_HEADER } = await import("@/lib/user-storage");

const beacon = () =>
  new Request("http://127.0.0.1:3000/api/metrics", {
    method: "POST",
    body: JSON.stringify({ session: "s1", u: "aaaaaaaaaaaa", events: [{ page: "/home", event: "fcp", value: 1 }] }),
  });

describe("/api/metrics answers with the gate's own refusal (lane 70754)", () => {
  beforeEach(() => {
    state.gate = null;
    state.afterQueue = [];
    state.recorded = [];
  });

  it.each([
    ["unavailable", () => Response.json({ error: "unavailable", retry: true }, { status: 503, headers: { "retry-after": "5" } })],
    ["signed out", () => Response.json({ error: "unauthorized" }, { status: 401, headers: { [SIGNED_OUT_HEADER]: "1" } })],
  ])("70754-3 (%s): the gate's Response is returned as is, the body unread, nothing queued", async (_label, make) => {
    const gate = make();
    state.gate = gate;
    const req = beacon();
    const res = await POST(req);
    for (const t of state.afterQueue.splice(0)) await t();
    expect({
      same: res === gate,
      status: res.status,
      retryAfter: res.headers.get("retry-after"),
      signedOut: res.headers.get(SIGNED_OUT_HEADER),
      bodyRead: req.bodyUsed,
      recorded: state.recorded.length,
    }).toEqual({
      same: true,
      status: gate.status,
      retryAfter: gate.headers.get("retry-after"),
      signedOut: gate.headers.get(SIGNED_OUT_HEADER),
      bodyRead: false,
      recorded: 0,
    });
  });

  it("control: a signed-in beacon is answered 204 and recorded once", async () => {
    const res = await POST(beacon());
    for (const t of state.afterQueue.splice(0)) await t();
    expect({ status: res.status, recorded: state.recorded }).toEqual({
      status: 204,
      recorded: [[{ session: "s1", page: "/home", event: "fcp", value: 1, meta: null, at: null }]],
    });
  });
});
