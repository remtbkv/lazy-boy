// Lane 72729 (review of lane 72722). Rem, Dec 23, 2026, on /usage: "I don't know why anyone else
// should be able to open that or even know that it exists." 72722's catch-all page under (app)
// made /usage and an unknown address both answer (app)/not-found.tsx, but it ran a function, an
// identity read and a CPU-meter entry for every stray address (/robots.txt, scanners, /api typos)
// and sent a signed-out one to /login with a 307 instead of a 404. Measured on a local
// `next start`, the two bodies still differed: the router tree named `usage` against the
// catch-all's param. src/proxy.ts replaces it: only /usage and /admin/* run it, and anyone whose
// cookie does not name OWNER_UID is rewritten to an address no route matches, so the answer is
// Next's prerendered 404, byte for byte what an unknown address gets.
import fs from "node:fs";
import path from "node:path";
import { encode } from "next-auth/jwt";
import { NextRequest } from "next/server";
import { afterEach, describe, expect, it } from "vitest";

const ROOT = path.resolve(__dirname, "..");
const SECRET = "lane72729-auth-secret-0123456789abcdef";
const OWNER = "remremremrem";
const FRIEND = "fffffffffffa";

process.env.AUTH_SECRET = SECRET;
process.env.OWNER_UID = OWNER;

async function cookie(uid: string, opts: { secure?: boolean; secret?: string } = {}): Promise<string> {
  const name = opts.secure ? "__Secure-authjs.session-token" : "authjs.session-token";
  const now = Math.floor(Date.now() / 1000);
  const jwe = await encode({ token: { sub: uid, uid, ep: 0, auth_time: now }, secret: opts.secret ?? SECRET, salt: name });
  return `${name}=${jwe}`;
}

async function answer(pathname: string, cookieHeader?: string): Promise<string> {
  const { proxy, MISSING } = await import("@/proxy");
  const headers = new Headers(cookieHeader ? { cookie: cookieHeader } : {});
  const res = await proxy(new NextRequest(`http://127.0.0.1:3000${pathname}`, { headers }));
  const rewrite = res.headers.get("x-middleware-rewrite");
  if (rewrite) return new URL(rewrite).pathname === MISSING ? "404" : `rewrite ${rewrite}`;
  return res.headers.get("x-middleware-next") === "1" ? "page" : `other ${res.status}`;
}

afterEach(() => {
  process.env.OWNER_UID = OWNER;
});

describe("72729: /usage and /admin/* answer anyone but Rem as an unknown address does", () => {
  it("no catch-all page under src/app, so an unknown address is the prerendered 404 and runs nothing", () => {
    const hits: string[] = [];
    const walk = (dir: string) => {
      for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, ent.name);
        if (ent.isDirectory()) {
          if (/^\[\[?\.\.\./.test(ent.name) && !p.includes(`${path.sep}api${path.sep}`)) hits.push(path.relative(ROOT, p));
          walk(p);
        }
      }
    };
    walk(path.join(ROOT, "src/app"));
    expect(hits).toEqual([]);
  });

  it("the proxy runs for /usage and /admin/* alone", async () => {
    const { config } = await import("@/proxy");
    expect(config.matcher).toEqual(["/usage", "/admin/:path*"]);
  });

  it("signed out, a friend, a forged cookie and a garbage cookie get the global 404", async () => {
    for (const p of ["/usage", "/admin/requests"]) {
      expect(await answer(p)).toBe("404");
      expect(await answer(p, await cookie(FRIEND))).toBe("404");
      expect(await answer(p, await cookie(FRIEND, { secure: true }))).toBe("404");
      expect(await answer(p, await cookie(OWNER, { secret: "not-the-secret-not-the-secret-000" }))).toBe("404");
      expect(await answer(p, "authjs.session-token=garbage")).toBe("404");
    }
  });

  it("Rem's cookie (plain or __Secure-) reaches the page, which still gates itself", async () => {
    expect(await answer("/usage", await cookie(OWNER))).toBe("page");
    expect(await answer("/usage", await cookie(OWNER, { secure: true }))).toBe("page");
    expect(await answer("/admin/requests", await cookie(OWNER))).toBe("page");
    for (const p of ["src/app/(app)/usage/page.tsx", "src/app/(app)/admin/requests/page.tsx"]) {
      expect(fs.readFileSync(path.join(ROOT, p), "utf8")).toMatch(/if \(!user\.admin\) notFound\(\);/);
    }
  });

  it("with OWNER_UID unset nobody gets through", async () => {
    delete process.env.OWNER_UID;
    expect(await answer("/usage", await cookie(OWNER))).toBe("404");
  });
});
