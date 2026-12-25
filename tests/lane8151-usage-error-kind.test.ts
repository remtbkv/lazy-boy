// Lane 8151 (finding 8136-1, test from lane 8136's repro). After 52fca10 a client can no longer
// post `server-error`, but it can post `js-error` with a server route as `page` and the same
// message. /usage's errors list (getClientLoadSpeed().errors) showed time, page and message with
// no kind, so that row looked exactly like the server's own. Each row now carries the kind of
// the event that wrote it, and /usage labels the server's rows.
// End to end on a local telemetry file: the real /api/metrics route and the real instrumentation
// `onRequestError`, the real recordClientMetrics, the real getClientLoadSpeed. The first test
// also holds that the server's own row lands at all (lane 8136's mutant 5, a server-error filter
// inside recordClientMetrics, survived the full suite before this file).
// The two tests share the file's telemetry store and run in order.
import { rmSync } from "node:fs";
import { afterAll, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ afterQueue: [] as (() => unknown)[] }));
const telDir = await vi.hoisted(async () => {
  const { mkdtempSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const path = await import("node:path");
  const dir = mkdtempSync(path.join(tmpdir(), "lb8151-"));
  process.env.TELEMETRY_DATABASE_URL = `file:${path.join(dir, "telemetry.db")}`;
  return dir;
});
// Remove this file's temp dirs after its tests (finding 71003-1).
afterAll(() => rmSync(telDir, { recursive: true, force: true }));
vi.mock("@/lib/auth", () => ({ auth: async () => ({ user: {}, uid: "aaaaaaaaaaaa", admin: true }) }));
vi.mock("next/server", () => ({ after: (task: () => unknown) => void state.afterQueue.push(task) }));

const PAGE = "/api/now-playing";
const MESSAGE = "1234567 the store is down";

async function serverError() {
  vi.stubEnv("NEXT_RUNTIME", "nodejs");
  try {
    const { onRequestError } = await import("@/instrumentation");
    const err = Object.assign(new Error("the store is down"), { digest: "1234567" });
    await onRequestError(
      err,
      { path: PAGE, method: "GET", headers: {} },
      { routerKind: "App Router", routePath: PAGE, routeType: "route", revalidateReason: undefined },
    );
  } finally {
    vi.unstubAllEnvs();
  }
}

async function clientJsError() {
  const { POST } = await import("@/app/api/metrics/route");
  const res = await POST(
    new Request("http://127.0.0.1:3000/api/metrics", {
      method: "POST",
      body: JSON.stringify({ session: "server", u: "aaaaaaaaaaaa", events: [{ page: PAGE, event: "js-error", meta: MESSAGE }] }),
    }),
  );
  expect(res.status).toBe(204);
  for (const task of state.afterQueue.splice(0)) await task();
}

describe("/usage errors list: each row says whether the server or a client wrote it", { shuffle: false }, () => {
  it("the server's own error lands through onRequestError and carries the server kind", async () => {
    await serverError();
    const { getClientLoadSpeed } = await import("@/lib/db");
    const { errors, pages } = await getClientLoadSpeed("aaaaaaaaaaaa");
    expect(errors.map(({ at: _at, ...rest }) => rest)).toEqual([{ page: PAGE, message: MESSAGE, kind: "server" }]);
    // Server rows feed the errors list only, never the per-page table.
    expect(pages.find((p) => p.page === PAGE)).toBeUndefined();
  });

  it("a client js-error on a server path carries the client kind, so it no longer reads as the server's", async () => {
    await clientJsError();
    const { getClientLoadSpeed } = await import("@/lib/db");
    const { errors, pages } = await getClientLoadSpeed("aaaaaaaaaaaa");
    const shown = errors.map(({ at: _at, ...rest }) => rest);
    expect(shown).toHaveLength(2);
    expect(shown).toContainEqual({ page: PAGE, message: MESSAGE, kind: "server" });
    expect(shown).toContainEqual({ page: PAGE, message: MESSAGE, kind: "client" });
    expect(shown[0], "the forged js-error and the real server-error render the same").not.toEqual(shown[1]);
    // Today's counting, kept as it was (lane 8151 For Rem): the client's js-error counts toward
    // that page's error count, the server's row does not.
    expect(pages.find((p) => p.page === PAGE)?.errors).toBe(1);
  });
});
