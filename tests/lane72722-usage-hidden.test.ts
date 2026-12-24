// Lane 72722 (Rem's call on /usage, Dec 23: "I should be able to open that. I don't know why anyone
// else should be able to open that or even know that it exists."). The page itself answers anyone
// but the admin with notFound() before any read. Lane 72729 replaced 72722's catch-all page with
// src/proxy.ts, which answers everyone but Rem with the global 404 before this page runs
// (tests/lane72729-usage-proxy.test.ts); this file keeps the page's own gate and the no-link check.
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ admin: false, signedIn: true }));
vi.mock("next/server", () => ({ after: () => {} }));
vi.mock("next/navigation", () => ({
  notFound: () => {
    throw new Error("NOT_FOUND");
  },
  redirect: (to: string) => {
    throw new Error(`REDIRECT ${to}`);
  },
}));
vi.mock("@/lib/require-user", () => ({
  requirePageUser: async () => {
    if (!state.signedIn) throw new Error("REDIRECT /login");
    return { uid: "bbbbbbbbbbbb", admin: state.admin };
  },
}));
vi.mock("@/lib/tz", () => ({ tzOffsetMinutes: async () => 0 }));
vi.mock("@/lib/db", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/lib/db")>()), forUser: () => ({}) }));
vi.mock("@/lib/capture-read", () => ({ readCapture: async () => ({ health: null, rpCooldownUntil: 0 }) }));
vi.mock("@/app/(app)/usage/telemetry", () => ({
  loadUsageTelemetry: async () => {
    throw new Error("telemetry read for a non-admin");
  },
}));

const ROOT = path.resolve(__dirname, "..");
const APP = path.join(ROOT, "src/app");

async function answer(load: () => Promise<{ default: () => Promise<unknown> }>): Promise<string> {
  try {
    await (await load()).default();
    return "rendered";
  } catch (e) {
    return (e as Error).message;
  }
}

afterEach(() => {
  state.admin = false;
  state.signedIn = true;
});

describe("72722: /usage is the admin's alone", () => {
  it("a signed-in friend gets notFound() from /usage, before any read", async () => {
    expect(await answer(() => import("@/app/(app)/usage/page"))).toBe("NOT_FOUND");
  });

  it("without a session /usage goes to sign-in", async () => {
    state.signedIn = false;
    expect(await answer(() => import("@/app/(app)/usage/page"))).toBe("REDIRECT /login");
  });

  it("no page, component or public file a friend loads links to /usage", () => {
    const hits: string[] = [];
    const walk = (dir: string) => {
      for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, ent.name);
        if (ent.isDirectory()) {
          if (p === path.join(APP, "(app)/usage") || p === path.join(APP, "api")) continue;
          walk(p);
        } else if (/\.(tsx?|json|webmanifest|html|txt)$/.test(ent.name)) {
          const code = fs
            .readFileSync(p, "utf8")
            .replace(/\/\*[\s\S]*?\*\//g, "")
            .replace(/(^|[^:])\/\/.*$/gm, "$1");
          if (/["'`(]\/usage\b/.test(code)) hits.push(path.relative(ROOT, p));
        }
      }
    };
    walk(APP);
    walk(path.join(ROOT, "src/components"));
    walk(path.join(ROOT, "public"));
    expect(hits).toEqual([]);
  });
});
