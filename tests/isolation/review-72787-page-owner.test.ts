// Review 72787 of fix/0780-page-owner. Each test states what the branch claims and fails on 60b8a10a.
// Two changes from the review's copy (lane 72789): F2's own beacon goes first, since the table exists only once
// something is recorded, and the census files are planted in a copy of src, where no other test's census sees them.
import "../lane71762-env";
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("next/headers", async () => (await import("../lane71762-world")).nextHeadersMock());
vi.mock("next/server", async (orig) => (await import("../lane71762-world")).nextServerMock(await orig()));

import { Browser, dbQuery, enrollAll, flushAfter, installFetch, request, run, signIn, type World } from "../lane71762-world";

const ROOT = path.resolve(__dirname, "../..");
let w: World;
const SHARED = new Browser("SHARED");
beforeAll(async () => {
  for (const k of ["error", "warn", "log"] as const) vi.spyOn(console, k).mockImplementation(() => {});
  installFetch();
  w = await enrollAll();
  await signIn(SHARED, "F1");
  await signIn(SHARED, "F2");
}, 120_000);

describe("POST /api/metrics from A's old tab, the browser now B's", () => {
  /** The body the real error boundary sends: AppError run with React's hooks called at once. */
  async function errorBeacon(): Promise<string> {
    vi.resetModules();
    vi.doMock("react", async (orig) => ({
      ...(await orig<typeof import("react")>()),
      useEffect: (f: () => void) => void f(),
      useState: (v: unknown) => [v, () => {}],
    }));
    let body: Blob | undefined;
    vi.stubGlobal("location", { pathname: "/home" });
    vi.stubGlobal("sessionStorage", { getItem: () => String(Date.now()), setItem: () => {} });
    vi.stubGlobal("navigator", { sendBeacon: (_: string, b: Blob) => ((body = b), true) });
    const { default: AppError } = await import("@/app/(app)/error");
    AppError({ error: Object.assign(new Error("A-tab-error"), { digest: "d1" }) });
    vi.doUnmock("react");
    return body!.text();
  }
  afterEach(() => vi.unstubAllGlobals());

  it("the error boundary's beacon is not filed under B", async () => {
    const body = await errorBeacon();
    vi.unstubAllGlobals();
    expect(body).toContain("A-tab-error");
    const { POST } = await import("@/app/api/metrics/route");
    const own = JSON.stringify({ session: "s", u: w.uid.F2, events: [{ page: "/home", event: "js-error", meta: "B-own-error" }] });
    for (const b of [own, body]) await run(SHARED, async () => POST(request("/api/metrics", { method: "POST", body: b })));
    await flushAfter();
    await new Promise((r) => setTimeout(r, 300));
    const control = await dbQuery("telemetry", "SELECT * FROM client_metrics WHERE meta = 'B-own-error'");
    expect(control.map((r) => Object.values(r).includes(w.uid.F2)), "the control").toEqual([true]);
    const rows = await dbQuery("telemetry", "SELECT * FROM client_metrics WHERE meta LIKE '%A-tab-error%'");
    expect(rows.filter((r) => Object.values(r).includes(w.uid.F2)).map((r) => r.meta), "A's tab's error, filed under B").toEqual([]);
  });
});

describe("the census fails on a new action or changing route without the check", () => {
  const file = "tests/isolation/tab-user.test.ts";
  const ACTION = `export async function wipeAction() {\n  return { ok: true };\n}\n`;
  const tree = mkdtempSync(path.join(tmpdir(), "lazyboy-census-"));
  cpSync(path.join(ROOT, "src"), path.join(tree, "src"), { recursive: true });
  afterAll(() => rmSync(tree, { recursive: true, force: true }));
  /** The two static tests of tab-user.test.ts, with one more file in the tree: do they notice? */
  function censusFails(rel: string, text: string): boolean {
    const p = path.join(tree, rel);
    mkdirSync(path.dirname(p), { recursive: true });
    writeFileSync(p, text, { flag: "wx" });
    try {
      const r = spawnSync("npx", ["vitest", "run", file, "tests/isolation/entry-points.test.ts", "-t", "every (action and changing route|entry point)"], { cwd: ROOT, encoding: "utf8", env: { ...process.env, CENSUS_ROOT: tree, VITEST: undefined } as NodeJS.ProcessEnv });
      if (!/Tests\s/.test(r.stdout)) throw new Error(r.stdout + r.stderr);
      return r.status !== 0;
    } finally {
      rmSync(p);
    }
  }
  it("control: with nothing planted they pass", () => {
    expect(censusFails("src/lib/zz-review-none.ts", "export {};\n")).toBe(false);
  }, 60_000);
  it.each([
    ["control: a use server file in src/app", "src/app/(app)/zz-review-actions.ts", `"use server";\n${ACTION}`],
    ["a use server file outside src/app", "src/lib/zz-review-actions.ts", `"use server";\n${ACTION}`],
    ["a comment above the directive", "src/app/(app)/zz-review2-actions.ts", `// A note.\n"use server";\n${ACTION}`],
    ["an inline action in a component", "src/app/(app)/zz-review-inline.tsx", `export function X() {\n  async function wipe() {\n    "use server";\n  }\n  return <form action={wipe} />;\n}\n`],
  ])("%s", (_n, rel, text) => {
    expect(censusFails(rel, text), `${rel} went unnoticed`).toBe(true);
  }, 60_000);

});
