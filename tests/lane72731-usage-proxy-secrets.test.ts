// Lane 72731 (second review of lane 72722's /usage work, nits). src/proxy.ts decoded the session
// cookie with AUTH_SECRET alone; Auth.js (next-auth 5.0.0-beta.31's setEnvDefaults, then
// @auth/core's) uses AUTH_SECRET, else NEXTAUTH_SECRET, else AUTH_SECRET_3, _2, _1 (those set),
// so a deployment on the numbered rotation list, or on NEXTAUTH_SECRET, 404'd the admin. The proxy
// now takes Auth.js's list. And a non-owner's /Usage, /USAGE and /usage/ answer as /usage does:
// Next's compiled matcher catches /usage/ (the proxy's 404) and is case-sensitive, so /Usage and
// /USAGE skip the proxy, and no route matches them either (the same global 404).
import path from "node:path";
import { encode } from "next-auth/jwt";
import { NextRequest } from "next/server";
import { afterEach, describe, expect, it } from "vitest";

const ROOT = path.resolve(__dirname, "..");
const OWNER = "remremremrem";
const FRIEND = "fffffffffffa";
const KEYS = ["AUTH_SECRET", "NEXTAUTH_SECRET", "AUTH_SECRET_1", "AUTH_SECRET_2", "AUTH_SECRET_3"] as const;
const S = (n: string) => `lane72731-${n}-0123456789abcdef0123456789`;
const saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));

function setEnv(env: Partial<Record<(typeof KEYS)[number], string>>) {
  for (const k of KEYS) {
    if (env[k] === undefined) delete process.env[k];
    else process.env[k] = env[k];
  }
}

afterEach(() => {
  for (const k of KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

process.env.OWNER_UID = OWNER;

async function cookie(uid: string, secret: string): Promise<string> {
  const name = "authjs.session-token";
  const now = Math.floor(Date.now() / 1000);
  return `${name}=${await encode({ token: { sub: uid, uid, ep: 0, auth_time: now }, secret, salt: name })}`;
}

async function answer(pathname: string, cookieHeader?: string): Promise<string> {
  const { proxy, MISSING } = await import("@/proxy");
  const headers = new Headers(cookieHeader ? { cookie: cookieHeader } : {});
  const res = await proxy(new NextRequest(`http://127.0.0.1:3000${pathname}`, { headers }));
  const rewrite = res.headers.get("x-middleware-rewrite");
  if (rewrite) return new URL(rewrite).pathname === MISSING ? "404" : `rewrite ${rewrite}`;
  return res.headers.get("x-middleware-next") === "1" ? "page" : `other ${res.status}`;
}

// Auth.js's own resolution of the secret, from the installed next-auth.
async function authJsSecrets(): Promise<string[]> {
  const envModule = path.join(ROOT, "node_modules/next-auth/lib/env.js");
  const { setEnvDefaults } = (await import(envModule)) as { setEnvDefaults: (c: { providers: unknown[]; secret?: string | string[] }) => void };
  const config: { providers: unknown[]; secret?: string | string[] } = { providers: [] };
  setEnvDefaults(config);
  const s = config.secret;
  return s === undefined ? [] : Array.isArray(s) ? s : [s];
}

describe("72731: the proxy decodes the cookie with Auth.js's secrets", () => {
  const cases: Partial<Record<(typeof KEYS)[number], string>>[] = [
    { AUTH_SECRET: S("a") },
    { AUTH_SECRET: S("a"), AUTH_SECRET_1: S("1") },
    { AUTH_SECRET_1: S("1"), AUTH_SECRET_2: S("2") },
    { AUTH_SECRET_1: S("1"), AUTH_SECRET_3: S("3") },
    { NEXTAUTH_SECRET: S("n"), AUTH_SECRET_1: S("1") },
    { AUTH_SECRET: "", AUTH_SECRET_2: S("2") },
    {},
  ];

  it("authSecrets() is Auth.js's list for each environment", async () => {
    const { authSecrets } = await import("@/proxy");
    for (const env of cases) {
      setEnv(env);
      expect(authSecrets(), JSON.stringify(Object.keys(env))).toEqual(await authJsSecrets());
    }
  });

  it("on the numbered rotation list, Rem's cookie under either secret reaches the page; a friend's still 404s", async () => {
    setEnv({ AUTH_SECRET_1: S("1"), AUTH_SECRET_2: S("2") });
    expect(await answer("/usage", await cookie(OWNER, S("2")))).toBe("page");
    expect(await answer("/usage", await cookie(OWNER, S("1")))).toBe("page");
    expect(await answer("/admin/requests", await cookie(OWNER, S("1")))).toBe("page");
    expect(await answer("/usage", await cookie(FRIEND, S("2")))).toBe("404");
    expect(await answer("/usage", await cookie(OWNER, S("x")))).toBe("404");
  });

  it("on NEXTAUTH_SECRET alone, Rem's cookie reaches the page", async () => {
    setEnv({ NEXTAUTH_SECRET: S("n") });
    expect(await answer("/usage", await cookie(OWNER, S("n")))).toBe("page");
  });
});

describe("72731: a non-owner's /Usage, /USAGE and /usage/ answer as /usage does", () => {
  it("each is either the proxy's 404 or matches no route (the same global 404)", async () => {
    setEnv({ AUTH_SECRET: S("a") });
    const { config } = await import("@/proxy");
    const info = (await import(path.join(ROOT, "node_modules/next/dist/build/analysis/get-page-static-info.js"))) as {
      getMiddlewareMatchers: (m: string[], c: object) => { regexp: string }[];
    };
    const rr = (await import(path.join(ROOT, "node_modules/next/dist/shared/lib/router/utils/route-regex.js"))) as {
      getRouteRegex: (route: string) => { re: RegExp };
    };
    const matchers = info.getMiddlewareMatchers(config.matcher, {}).map((m) => new RegExp(m.regexp));
    const routed = (p: string) => rr.getRouteRegex("/usage").re.test(p);
    const friend = await cookie(FRIEND, S("a"));
    const seen: Record<string, string> = {};
    for (const p of ["/usage", "/Usage", "/USAGE", "/usage/"]) {
      for (const c of [undefined, friend]) {
        const viaProxy = matchers.some((re) => re.test(p));
        seen[`${p} ${c ? "friend" : "signed out"}`] = viaProxy ? await answer(p, c) : routed(p) ? "page" : "404";
      }
    }
    expect(seen).toEqual({
      "/usage signed out": "404",
      "/usage friend": "404",
      "/Usage signed out": "404",
      "/Usage friend": "404",
      "/USAGE signed out": "404",
      "/USAGE friend": "404",
      "/usage/ signed out": "404",
      "/usage/ friend": "404",
    });
  });
});
