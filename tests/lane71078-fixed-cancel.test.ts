// Lane 71078, finding 71078-3: auth.ts:156-157 "A failed sign-in lands on /login with ?error=<code>,
// which the page explains, never on Auth.js's generic error page." Drives the REAL @auth/core with
// the config src/lib/auth.ts hands NextAuth (captured as lane70268's test does) through
// csrf -> signin/spotify -> callback with Spotify's `error=access_denied` (the person pressed Cancel
// on the consent screen). No network: fetch is stubbed to throw. Landed by lane 71116 with the fix.
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";

const st = vi.hoisted(() => ({ cfg: null as null | Record<string, unknown>, fetches: 0 }));

vi.mock("next-auth", async () => {
  // @auth/core comes in through next-auth's exact pin; do not add it to package.json, or the test
  // could drive a core next-auth does not run (finding 71315-1, lane 71337; the last case checks the pin).
  const core = await vi.importActual<typeof import("@auth/core")>("@auth/core");
  return {
    default: (cfg: Record<string, unknown>) => {
      st.cfg = cfg;
      return { handlers: {}, signIn: async () => {}, signOut: async () => {}, auth: async () => null };
    },
    customFetch: core.customFetch,
  };
});
vi.mock("@/lib/token-store-owner", () => ({
  ownerTokenStore: () => ({
    async get() { return null; },
    async set() {},
    async clear() {},
    async lock() { return "l"; },
    async unlock() {},
  }),
}));
vi.stubGlobal("fetch", async () => {
  st.fetches++;
  throw new Error("no network in this test");
});

process.env.SPOTIFY_CLIENT_ID = "cid";
process.env.SPOTIFY_CLIENT_SECRET = "csecret";
await import("@/lib/auth");
const { Auth } = await import("@auth/core");

const ORIGIN = "http://127.0.0.1:3000";

function cookieJar() {
  const jar = new Map<string, string>();
  return {
    take(res: Response) {
      for (const c of res.headers.getSetCookie()) {
        const [pair] = c.split(";");
        const i = pair.indexOf("=");
        jar.set(pair.slice(0, i), pair.slice(i + 1));
      }
    },
    header: () => [...jar].map(([k, v]) => `${k}=${v}`).join("; "),
  };
}

async function landing(query: string): Promise<string> {
  const config = { ...(st.cfg as object), secret: "lane71078-test-secret-0123456789abcdef", basePath: "/api/auth" } as Parameters<typeof Auth>[1];
  const jar = cookieJar();
  const csrfRes = await Auth(new Request(`${ORIGIN}/api/auth/csrf`), config);
  jar.take(csrfRes);
  const { csrfToken } = (await csrfRes.json()) as { csrfToken: string };
  const signinRes = await Auth(
    new Request(`${ORIGIN}/api/auth/signin/spotify`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", cookie: jar.header() },
      body: new URLSearchParams({ csrfToken, callbackUrl: `${ORIGIN}/home` }),
    }),
    config,
  );
  jar.take(signinRes);
  const authorize = new URL(signinRes.headers.get("location") ?? "");
  expect(authorize.origin + authorize.pathname).toBe("https://accounts.spotify.com/authorize");
  const state = authorize.searchParams.get("state") ?? "";
  const cb = await Auth(
    new Request(`${ORIGIN}/api/auth/callback/spotify?${query}&state=${encodeURIComponent(state)}`, {
      headers: { cookie: jar.header() },
    }),
    config,
  );
  return cb.headers.get("location") ?? `(status ${cb.status})`;
}

describe("71078-3: where a cancelled Spotify consent lands", () => {
  it("control: an error-kind failure (a callback with no state cookie) does land on /login", async () => {
    const config = { ...(st.cfg as object), secret: "lane71078-test-secret-0123456789abcdef", basePath: "/api/auth" } as Parameters<typeof Auth>[1];
    const res = await Auth(new Request(`${ORIGIN}/api/auth/callback/spotify?code=x&state=y`), config);
    expect(res.headers.get("location")).toBe(`${ORIGIN}/login?error=Configuration`);
    expect(st.fetches).toBe(0);
  });

  it("the person who presses Cancel lands on /login?error=..., as auth.ts:156-157 says", async () => {
    const loc = await landing("error=access_denied&error_description=user_denied");
    expect(st.fetches).toBe(0);
    expect(loc.startsWith(`${ORIGIN}/login?error=`), loc).toBe(true);
  });

  it("71315-1: the hoisted @auth/core is the version next-auth pins, so this file drives the core next-auth runs", () => {
    const pkg = (p: string) => JSON.parse(fs.readFileSync(path.join(process.cwd(), p), "utf8"));
    const nextAuthPkg = pkg("node_modules/next-auth/package.json") as { dependencies: Record<string, string> };
    const corePkg = pkg("node_modules/@auth/core/package.json") as { version: string };
    expect(nextAuthPkg.dependencies["@auth/core"]).toBe(corePkg.version);
  });
});
