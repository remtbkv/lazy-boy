// Lane 8181 (finding 8165-3, adapted from lane 8165's probe). be1763a labels the server's own
// rows in /usage's errors list (`e.kind === "server"` in UsagePage), but lane8151's test stops at
// getClientLoadSpeed, so inverting that condition passed the full suite. This renders the real
// page to markup and holds the label on the server's row and off a browser's row.
// End to end on a local telemetry file: the real instrumentation `onRequestError`, the real
// /api/metrics route, the real recordClientMetrics and getClientLoadSpeed, the real UsagePage
// (gate, tz and the user's store mocked; liveCounters answers null with no Turso token).
import { rmSync } from "node:fs";
import { afterAll, describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { ESCAPED, unescape } from "./copy-text";

const state = vi.hoisted(() => ({ afterQueue: [] as (() => unknown)[] }));
const telDir = await vi.hoisted(async () => {
  const { mkdtempSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const path = await import("node:path");
  const dir = mkdtempSync(path.join(tmpdir(), "lb8181-"));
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
vi.mock("@/lib/tz", () => ({ tzOffsetMinutes: async () => 0 }));
vi.mock("@/lib/db", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/db")>();
  return { ...real, forUser: () => ({ getCaptureHealth: async () => null }) };
});

const PAGE = "/api/now-playing";
const SERVER_MESSAGE = "1234567 the store is down";
const CLIENT_MESSAGE = "the browser saw it fail";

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
      body: JSON.stringify({ session: "server", u: "aaaaaaaaaaaa", events: [{ page: PAGE, event: "js-error", meta: CLIENT_MESSAGE }] }),
    }),
  );
  expect(res.status).toBe(204);
  for (const task of state.afterQueue.splice(0)) await task();
}

/** The text of each <li> in /usage's errors list, tags stripped, as a reader sees it. */
async function renderedErrorRows(): Promise<string[]> {
  const UsagePage = (await import("@/app/(app)/usage/page")).default;
  const html = renderToStaticMarkup(await UsagePage());
  const rows = [...html.matchAll(/<li class="text-xs leading-relaxed text-muted-foreground">([\s\S]*?)<\/li>/g)];
  return rows.map((m) => m[1].replace(/<!-- -->/g, "").replace(/<[^>]+>/g, "").replace(ESCAPED, unescape));
}

describe("/usage errors list: the server label sits on the server's rows only", () => {
  it("the server's row reads 'server <page>', a browser's js-error on the same page carries no server label (it reads 'browser' since lane 72722)", async () => {
    await serverError();
    await clientJsError();
    const rows = await renderedErrorRows();
    expect(rows).toHaveLength(2);
    const serverRow = rows.find((r) => r.includes(SERVER_MESSAGE));
    const clientRow = rows.find((r) => r.includes(CLIENT_MESSAGE));
    expect(serverRow).toContain(` server ${PAGE} ${SERVER_MESSAGE}`);
    expect(clientRow).toContain(` ${PAGE} ${CLIENT_MESSAGE}`);
    expect(clientRow).not.toContain("server");
  });
});
