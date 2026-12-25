// Lane 72722 (Rem's call Q27 A, Dec 23, 2026, queue 8165-1): /usage marks a browser-reported
// error row apart from the server's own, always. Before, a browser row carried no label, so a
// js-error whose page field reads "server /api/now-playing" rendered as
// "server /api/now-playing <message>", the same text as onRequestError's row. Now every row
// names its source ("server" or "browser") in a label outside the page's own span.
// Built on lane 8181's end-to-end setup: real onRequestError, real /api/metrics, real UsagePage.
import { rmSync } from "node:fs";
import { afterAll, describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { ESCAPED, unescape } from "./copy-text";

const state = vi.hoisted(() => ({ afterQueue: [] as (() => unknown)[] }));
const telDir = await vi.hoisted(async () => {
  const { mkdtempSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const path = await import("node:path");
  const dir = mkdtempSync(path.join(tmpdir(), "lb72722-"));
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
const FORGED_PAGE = `server ${PAGE}`;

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
      body: JSON.stringify({ session: "server", u: "aaaaaaaaaaaa", events: [{ page: FORGED_PAGE, event: "js-error", meta: SERVER_MESSAGE }] }),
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

describe("72722 (Q27 A): /usage tells a browser's error row from the server's", () => {
  it("a forged page field cannot make a browser row read as the server's", async () => {
    await serverError();
    await clientJsError();
    const rows = await renderedErrorRows();
    expect(rows).toHaveLength(2);
    expect(rows[0]).not.toBe(rows[1]);
    const serverRow = rows.find((r) => !r.includes(` browser ${FORGED_PAGE}`))!;
    const browserRow = rows.find((r) => r.includes(` browser ${FORGED_PAGE}`))!;
    expect(serverRow).toContain(` server ${PAGE} ${SERVER_MESSAGE}`);
    expect(serverRow).not.toContain("browser");
    expect(browserRow).toContain(` browser ${FORGED_PAGE} ${SERVER_MESSAGE}`);
  });
});
