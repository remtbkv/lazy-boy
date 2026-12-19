// Lane 71724: the scripted Turso Platform API and local database files that scripts/invite.mjs and
// scripts/user.mjs run against in tests/lane71724-*.test.ts. The same scaffold as
// tests/isolation/invite-user-scripts.test.ts, plus hooks a test uses to crash or interleave a step: `onCreate`
// and `onDelete` run inside the platform call, before it answers. No Keychain, no network.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createClient } from "@libsql/client";

export const PLATFORM_SECRET = "PLATFORM-SECRET-do-not-print";

type Hooks = { onCreate?: (name: string) => Promise<void> | void; onDelete?: (name: string) => Promise<void> | void; failOpen?: (url: string) => boolean };
export type Scripted = ReturnType<typeof scriptedPlatform>;

export function scriptedPlatform(appDbUrl: string) {
  const dir = mkdtempSync(path.join(process.env.TMPDIR ?? tmpdir(), "lazyboy-71724-"));
  const dbs: Record<string, { Hostname: string; group: string }> = { "lazyboy-app": { Hostname: "lazyboy-app-remtbkv.example", group: "default" } };
  const logs: string[] = [];
  const clock = { now: Date.now() };
  const hooks: Hooks = {};
  const fileFor = (host: string) => (host.startsWith("lazyboy-app-") ? appDbUrl : `file:${path.join(dir, `${host}.db`)}`);
  let n = 0;
  const deps = (env: Record<string, string> = {}) => ({
    env: { TELEMETRY_DATABASE_URL: `file:${path.join(dir, "telemetry.db")}`, ...env },
    platformToken: () => PLATFORM_SECRET,
    fetch: async (url: string, init: RequestInit) => {
      const p = url.replace("https://api.turso.tech/v1/organizations/remtbkv", "");
      const body = init.body ? JSON.parse(String(init.body)) : null;
      // Turso's list, which the deletion guard reads since restore8 (lane 71721's port to converge/final).
      if (init.method === "GET" && p === "/databases") return Response.json({ databases: Object.keys(dbs).map((Name) => ({ Name })) });
      const one = /^\/databases\/([^/?]+)$/.exec(p);
      if (init.method === "GET" && one) {
        const d = dbs[one[1]];
        return d ? Response.json({ database: { Name: one[1], ...d } }) : Response.json({ error: "not found" }, { status: 404 });
      }
      if (init.method === "DELETE" && one) {
        if (!dbs[one[1]]) return Response.json({ error: "not found" }, { status: 404 });
        await hooks.onDelete?.(one[1]);
        rmSync(fileFor(dbs[one[1]].Hostname).slice(5), { force: true });
        delete dbs[one[1]];
        return Response.json({ database: one[1] });
      }
      if (init.method === "POST" && p === "/databases") {
        await hooks.onCreate?.(body.name);
        dbs[body.name] = { Hostname: `${body.name}-remtbkv.example`, group: body.group };
        return Response.json({ database: { Name: body.name, Hostname: dbs[body.name].Hostname } });
      }
      const tok = /^\/databases\/([^/]+)\/auth\/tokens\?expiration=1h&authorization=(full-access|read-only)$/.exec(p);
      if (init.method === "POST" && tok) return Response.json({ jwt: `jwt-${tok[1]}` });
      return Response.json({ error: "unscripted" }, { status: 500 });
    },
    open: (url: string) => {
      if (hooks.failOpen?.(url)) throw new Error(`scripted: cannot open ${url}`);
      return createClient({ url: url.startsWith("file:") ? url : fileFor(url.replace("https://", "")), intMode: "number" });
    },
    log: (s: string) => void logs.push(s),
    now: () => clock.now,
    randomBytes: (k: number) => {
      n++;
      return Buffer.alloc(k, n * 7 + 1);
    },
    sleep: async (ms: number) => {
      clock.now += ms;
    },
  });
  const linkToken = () => {
    const all = [...logs.join("\n").matchAll(/\/api\/join\/link\?t=([A-Za-z0-9_-]+)/g)];
    return all.length ? all[all.length - 1][1] : null;
  };
  return { dir, dbs, logs, clock, hooks, fileFor, deps, linkToken, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}
