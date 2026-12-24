// Lane 72722 (Rem's call on /usage, Dec 23: "I should be able to open that. I don't know why anyone
// else should be able to open that or even know that it exists."). Anyone but the admin gets the
// answer an address that matches no page gets. Before this lane an unknown address fell through
// to Next's built-in 404 outside the app's layout, while /usage for a friend answered
// src/app/(app)/not-found.tsx inside it, so the two told apart a page that exists from one that
// does not. The catch-all under (app) sends every unknown address down /usage's own path:
// requirePageUser, then notFound() into the same not-found.tsx.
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
const CATCH_ALL = path.join(APP, "(app)/[...missing]/page.tsx");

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
  it("an unknown address resolves inside (app), beside /usage, to the same not-found.tsx", () => {
    expect(fs.existsSync(CATCH_ALL)).toBe(true);
    expect(fs.existsSync(path.join(APP, "(app)/not-found.tsx"))).toBe(true);
    // No not-found.tsx above (app) that an unknown address could reach instead.
    expect(fs.existsSync(path.join(APP, "not-found.tsx"))).toBe(false);
    expect(fs.existsSync(path.join(APP, "global-not-found.tsx"))).toBe(false);
  });

  it("a signed-in friend gets the same answer from /usage and from an unknown address", async () => {
    const usage = await answer(() => import("@/app/(app)/usage/page"));
    const unknown = await answer(() => import(CATCH_ALL));
    expect(usage).toBe("NOT_FOUND");
    expect(unknown).toBe(usage);
  });

  it("without a session both go to sign-in, and the admin is the only one /usage renders for", async () => {
    state.signedIn = false;
    expect(await answer(() => import("@/app/(app)/usage/page"))).toBe("REDIRECT /login");
    expect(await answer(() => import(CATCH_ALL))).toBe("REDIRECT /login");
    state.signedIn = true;
    state.admin = true;
    // The admin still gets not-found for an address that does not exist.
    expect(await answer(() => import(CATCH_ALL))).toBe("NOT_FOUND");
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
