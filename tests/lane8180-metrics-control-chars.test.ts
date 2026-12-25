// Finding 8165-2 (lane 8180): /api/metrics refused a reserved event name by an exact match, so
// `server-error` or `isolation` with a control character after it got past the check. The local
// libSQL client reads a stored `server-error` + NUL back as `server-error`, so /usage gave a
// browser's row the server kind, and `isolation` + NUL was stored where the health check's SQL
// count does not see it. The route now drops any event name holding a control character. Runs
// the real route into a throwaway local telemetry file (adapted from lane 8165's probe).
import { rmSync } from "node:fs";
import { afterAll, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ afterQueue: [] as (() => unknown)[] }));
const telDir = await vi.hoisted(async () => {
  const { mkdtempSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const path = await import("node:path");
  const dir = mkdtempSync(path.join(tmpdir(), "lb8180-"));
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

const MESSAGE = "1234567 the store is down";

async function post(events: unknown[]) {
  const { POST } = await import("@/app/api/metrics/route");
  const res = await POST(
    new Request("http://127.0.0.1:3000/api/metrics", {
      method: "POST",
      body: JSON.stringify({ session: "server", u: "aaaaaaaaaaaa", events }),
    }),
  );
  expect(res.status).toBe(204);
  for (const task of state.afterQueue.splice(0)) await task();
}

describe("/api/metrics drops event names with control characters (8165-2)", () => {
  it("stores the plain browser event and none of the reserved names with a NUL or an ESC after them", async () => {
    await post([
      { page: "/api/now-playing", event: "server-error\u0000", meta: MESSAGE },
      { page: "/api/now-playing", event: "server-error\u001b", meta: MESSAGE },
      { page: "server", event: "isolation\u0000", meta: "owner-mismatch|aaaaaaaaaaaa" },
      { page: "server", event: "isolation\u001b", meta: "owner-mismatch|aaaaaaaaaaaa" },
      { page: "/home", event: "fcp", value: 812 },
    ]);
    const db = await import("@/lib/db");
    const { createClient } = await import("@libsql/client");
    const client = createClient({ url: process.env.TELEMETRY_DATABASE_URL! });
    const stored = await client.execute("SELECT page, hex(event) AS hx, value FROM client_metrics ORDER BY id");
    expect(stored.rows.map((r) => ({ page: r.page, hex: r.hx, value: r.value }))).toEqual([
      { page: "/home", hex: Buffer.from("fcp").toString("hex").toUpperCase(), value: 812 },
    ]);
    const { errors } = await db.getClientLoadSpeed("aaaaaaaaaaaa");
    expect(errors.filter((e) => e.message === MESSAGE)).toEqual([]);
    expect(stored.rows.filter((r) => r.hx === Buffer.from("isolation").toString("hex").toUpperCase()).length /* main's isolationEventsAfter count, gone on production (lane 71710) */).toBe(0);
    client.close();
  });
});
