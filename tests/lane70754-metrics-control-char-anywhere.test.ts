// Lane 70754 (hand mutants of /api/metrics after e6a27e61), finding 70754-2: route.ts:48 drops an
// event name holding a control character anywhere, but lane8180-metrics-control-chars.test.ts
// posts the control character only at the end of the name, so CONTROL_CHAR anchored to the end
// (route.ts:22 `/\p{Cc}$/u`, mutant U8) passes every test. With it, `server-error` + NUL + one more
// character is stored. Runs the real route into a throwaway local telemetry file, as lane 8180's
// test does, and reports what /usage and the health check would read back.
import { rmSync } from "node:fs";
import { afterAll, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ afterQueue: [] as (() => unknown)[] }));
const telDir = await vi.hoisted(async () => {
  const { mkdtempSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const path = await import("node:path");
  const dir = mkdtempSync(path.join(tmpdir(), "lb70754-"));
  process.env.TELEMETRY_DATABASE_URL = `file:${path.join(dir, "telemetry.db")}`;
  return dir;
});
// Remove this file's temp dirs after its tests (finding 71003-1).
afterAll(() => rmSync(telDir, { recursive: true, force: true }));
const USER = { uid: "aaaaaaaaaaaa", admin: true };
vi.mock("@/lib/require-user", () => ({
  requirePageUser: async () => USER,
  requireRouteUser: async () => USER,
}));
vi.mock("next/server", () => ({ after: (task: () => unknown) => void state.afterQueue.push(task) }));

const MESSAGE = "7654321 the store is down";

describe("/api/metrics drops an event name with a control character anywhere in it (lane 70754)", () => {
  it("70754-2: a control character before the end of a reserved name, or first, is dropped too", async () => {
    const { POST } = await import("@/app/api/metrics/route");
    const res = await POST(
      new Request("http://127.0.0.1:3000/api/metrics", {
        method: "POST",
        body: JSON.stringify({
          session: "server",
          u: "aaaaaaaaaaaa",
          events: [
            { page: "/api/now-playing", event: "server-error\u0000x", meta: MESSAGE },
            { page: "/api/now-playing", event: "\u0000server-error", meta: MESSAGE },
            { page: "server", event: "isolation\u0000x", meta: "owner-mismatch|aaaaaaaaaaaa" },
            { page: "server", event: "isolation\u001bx", meta: "owner-mismatch|aaaaaaaaaaaa" },
            { page: "/home", event: "fcp", value: 812 },
          ],
        }),
      }),
    );
    for (const task of state.afterQueue.splice(0)) await task();
    const db = await import("@/lib/db");
    const { createClient } = await import("@libsql/client");
    const client = createClient({ url: process.env.TELEMETRY_DATABASE_URL! });
    const stored = await client.execute("SELECT page, hex(event) AS hx, value FROM client_metrics ORDER BY id");
    const { errors } = await db.getClientLoadSpeed("aaaaaaaaaaaa");
    client.close();
    expect({
      status: res.status,
      stored: stored.rows.map((r) => ({ page: r.page, hex: r.hx, value: r.value })),
      shownAsErrors: errors.filter((e) => e.message === MESSAGE).map((e) => e.kind),
      isolationCount: stored.rows.filter((r) => r.hx === Buffer.from("isolation").toString("hex").toUpperCase()).length /* main's isolationEventsAfter count, gone on production (lane 71710) */,
    }).toEqual({
      status: 204,
      stored: [{ page: "/home", hex: Buffer.from("fcp").toString("hex").toUpperCase(), value: 812 }],
      shownAsErrors: [],
      isolationCount: 0,
    });
  });
});
