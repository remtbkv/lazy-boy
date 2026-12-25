// Lane 8125 (finding 8101-2): /api/metrics drops a client-sent `server-error`, an event only the
// server writes (src/instrumentation.ts), which /usage lists as a server error. The first case is
// lane 8101's red case (lane8101-metrics-route-contract.test.ts, "drops server-error"), copied
// as is. The controls hold what the fix keeps: a normal client event is still stored, and
// instrumentation's own server-error write still lands.
import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ afterQueue: [] as (() => unknown)[], recorded: [] as unknown[][] }));
vi.mock("@/lib/auth", () => ({ auth: async () => ({ user: {}, uid: "aaaaaaaaaaaa", admin: true }) }));
vi.mock("@/lib/db", () => ({
  recordClientMetrics: async (rows: unknown[]) => {
    state.recorded.push(rows);
  },
}));
vi.mock("next/server", () => ({ after: (task: () => unknown) => void state.afterQueue.push(task) }));

beforeEach(() => {
  vi.resetModules();
  state.afterQueue = [];
  state.recorded = [];
});

async function post(body: string): Promise<number> {
  const { POST } = await import("@/app/api/metrics/route");
  const res = await POST(new Request("http://127.0.0.1:3000/api/metrics", { method: "POST", body }));
  for (const task of state.afterQueue.splice(0)) await task();
  return res.status;
}

describe("/api/metrics and the server-only `server-error` event", () => {
  it("drops `server-error`, an event only the server writes", async () => {
    const status = await post(
      JSON.stringify({
        session: "s",
        u: "aaaaaaaaaaaa",
        events: [
          { page: "/api/now-playing", event: "server-error", meta: "1234567 forged: the store is down" },
          { page: "/home", event: "isolation", meta: "owner-mismatch" },
        ],
      }),
    );
    expect(status).toBe(204);
    expect(state.recorded.flat()).toEqual([]);
  });

  it("control: normal client events are still stored", async () => {
    const status = await post(
      JSON.stringify({
        session: "s",
        u: "aaaaaaaaaaaa",
        events: [
          { page: "/home", event: "js-error", meta: "TypeError: x is undefined" },
          { page: "/home", event: "lcp", value: 800 },
        ],
      }),
    );
    expect(status).toBe(204);
    const rows = state.recorded.flat() as { event: string; page: string; value: number | null; meta: string | null }[];
    expect(rows.map((r) => [r.event, r.page, r.value, r.meta])).toEqual([
      ["js-error", "/home", null, "TypeError: x is undefined"],
      ["lcp", "/home", 800, null],
    ]);
  });

  it("control: instrumentation's own server-error write still lands", async () => {
    vi.stubEnv("NEXT_RUNTIME", "nodejs");
    try {
      const { onRequestError } = await import("@/instrumentation");
      const err = Object.assign(new Error("the store is down"), { digest: "1234567" });
      await onRequestError(
        err,
        { path: "/api/now-playing", method: "GET", headers: {} },
        { routerKind: "App Router", routePath: "/api/now-playing", routeType: "route", revalidateReason: undefined },
      );
    } finally {
      vi.unstubAllEnvs();
    }
    expect(state.recorded.flat()).toEqual([
      { session: "server", page: "/api/now-playing", event: "server-error", value: null, meta: "1234567 the store is down" },
    ]);
  });
});
