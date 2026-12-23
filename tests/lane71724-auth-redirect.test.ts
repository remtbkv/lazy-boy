// Lane 71724: the sign-in half of the sign-up surface through the REAL Auth.js (src/lib/auth.ts, the authz
// harness of docs/multi-user/AUTHZ.md): an open redirect through Auth.js's callbackUrl (form field, query, or a
// planted callback-url cookie) or the sign-out's, Auth.js's own CSRF check on the sign-in POST, and the invite
// claim run through the OAuth callback twice (two tabs, then a second account with the same request cookie).
// Each `it` is one check; a red one is a finding (REPORT.md in the lane folder).
//
// Nothing here touches a real store, Spotify or Vercel: the scripted Spotify of tests/isolation/authz-harness.ts
// answers the token exchange and /v1/me per OAuth code (code-A is friend A, code-B friend B).
import { createClient } from "@libsql/client";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("next/headers", async () => (await import("./isolation/authz-context")).nextHeadersMock());
vi.mock("next/server", async (orig) => (await import("./isolation/authz-context")).nextServerMock(await orig()));

import { appDatabaseUrl, createJoinRequest } from "@/lib/app-db";
import { REQUEST_COOKIE, signRequestCookie } from "@/lib/request-cookie";
import { ctx } from "./isolation/authz-context";
import { become, installSpotify, request, seedRem } from "./isolation/authz-harness";
import { seedApprovedInvite } from "./isolation/harness";

const A = "aaaaaaaaaaaa";
const ORIGIN = "http://127.0.0.1:3000";
const app = () => createClient({ url: appDatabaseUrl(), intMode: "number" });
const EVIL = ["https://evil.example/", "//evil.example/", "/\\evil.example", "https://127.0.0.1:3000.evil.example/", "http://127.0.0.1.evil.example:3000/","http://127.0.0.1:3000@evil.example/", "javascript:alert(1)"];

beforeAll(() => installSpotify());
beforeEach(async () => {
  await seedRem();
  const c = app();
  await c.execute("DELETE FROM requests");
  await c.execute({ sql: "DELETE FROM user_tokens WHERE uid = ?", args: [A] });
  await c.execute({ sql: "DELETE FROM users WHERE uid = ?", args: [A] });
  c.close();
  await become("anon");
});
afterEach(() => vi.unstubAllEnvs());

async function authRoute(method: "GET" | "POST", path: string, init: { body?: string; headers?: Record<string, string> } = {}) {
  const { GET, POST } = await import("@/app/api/auth/[...nextauth]/route");
  const { NextRequest } = await import("next/server");
  const req = request(path, { method, body: init.body, headers: init.headers });
  return (method === "GET" ? GET : POST)(new NextRequest(req));
}
function absorb(res: Response): void {
  for (const c of res.headers.getSetCookie()) {
    const [kv, ...attrs] = c.split(";");
    const i = kv.indexOf("=");
    const value = kv.slice(i + 1);
    if (!value || attrs.some((a) => /max-age=0|expires=thu, 01 jan 1970/i.test(a.trim()))) ctx.cookies.delete(kv.slice(0, i));
    else ctx.cookies.set(kv.slice(0, i), value);
  }
}
async function csrf(): Promise<string> {
  const res = await authRoute("GET", "/api/auth/csrf");
  absorb(res);
  return ((await res.json()) as { csrfToken: string }).csrfToken;
}
/** The OAuth round trip as `person`, starting from a sign-in POST with this callbackUrl. */
async function signInVia(person: string, callbackUrl: string, plant?: string): Promise<{ start: Response; done: Response }> {
  const token = await csrf();
  const start = await authRoute("POST", "/api/auth/signin/spotify", {
    body: new URLSearchParams({ csrfToken: token, callbackUrl }).toString(),
    headers: { "content-type": "application/x-www-form-urlencoded" },
  });
  absorb(start);
  const state = new URL(start.headers.get("location") ?? `${ORIGIN}/`).searchParams.get("state") ?? "none";
  if (plant !== undefined) ctx.cookies.set("authjs.callback-url", encodeURIComponent(plant));
  const done = await authRoute("GET", `/api/auth/callback/spotify?code=code-${person}&state=${encodeURIComponent(state)}`);
  absorb(done);
  return { start, done };
}
const sameOrigin = (loc: string | null) => {
  if (!loc) return true;
  const u = new URL(loc, ORIGIN);
  return u.origin === ORIGIN && !/^javascript:/i.test(loc);
};
async function approvedRequestFor(uid: string, email = "a@example.test"): Promise<string> {
  vi.stubEnv("SIGNUPS", "invite");
  const r = await createJoinRequest({ email, name: "", agreed: true, now: Date.now() });
  if (!r.ok) throw new Error(r.reason);
  const c = app();
  await seedApprovedInvite(c, { rid: r.id, uid, invitedAt: Date.now() - 3_600_000 });
  c.close();
  return r.id;
}

describe("1f. open redirect through Auth.js", () => {
  it("a sign-in POST's callbackUrl off this origin never becomes the post-sign-in redirect", async () => {
    // Positive control: the round trip completes and honors a same-origin callbackUrl, so a same-origin answer
    // below is Auth.js's redirect check, not a failed sign-in.
    expect((await signInVia("REM", "/playlists")).done.headers.get("location")).toBe(`${ORIGIN}/playlists`);
    for (const evil of EVIL) {
      await become("anon");
      const { start, done } = await signInVia("REM", evil);
      // Spotify's consent, or (an unparseable callbackUrl makes Auth.js throw) this origin's /login?error=Configuration.
      const s = start.headers.get("location") ?? "";
      expect(/^https:\/\/accounts\.spotify\.com\//.test(s) || sameOrigin(s), `${evil} -> start ${s}`).toBe(true);
      expect(sameOrigin(done.headers.get("location")), `${evil} -> ${done.headers.get("location")}`).toBe(true);
    }
  });

  it("a callback-url cookie planted off this origin before the callback is not followed", async () => {
    for (const evil of EVIL) {
      await become("anon");
      const { done } = await signInVia("REM", "/home", evil);
      expect(sameOrigin(done.headers.get("location")), `${evil} -> ${done.headers.get("location")}`).toBe(true);
    }
  });

  it("GET /api/auth/signin and the sign-out POST send nobody off this origin", async () => {
    for (const evil of EVIL) {
      await become("anon");
      const g = await authRoute("GET", `/api/auth/signin?callbackUrl=${encodeURIComponent(evil)}`);
      expect(sameOrigin(g.headers.get("location")), `signin ${evil} -> ${g.headers.get("location")}`).toBe(true);
      await become("rem");
      const token = await csrf();
      const o = await authRoute("POST", "/api/auth/signout", {
        body: new URLSearchParams({ csrfToken: token, callbackUrl: evil }).toString(),
        headers: { "content-type": "application/x-www-form-urlencoded" },
      });
      expect(sameOrigin(o.headers.get("location")), `signout ${evil} -> ${o.headers.get("location")}`).toBe(true);
    }
  });
});

describe("1e. CSRF on Auth.js's sign-in", () => {
  it("a sign-in POST from another site without Auth.js's CSRF token starts no OAuth", async () => {
    const res = await authRoute("POST", "/api/auth/signin/spotify", {
      body: new URLSearchParams({ callbackUrl: "/home" }).toString(),
      headers: { "content-type": "application/x-www-form-urlencoded", origin: "https://evil.example" },
    });
    expect(res.headers.get("location") ?? "").not.toMatch(/accounts\.spotify\.com/);
  });
});

describe("2c/2d. the claim through the OAuth callback", () => {
  it("friend A's second tab, after the first claimed: the same uid, one row, one token row", async () => {
    const rid = await approvedRequestFor(A);
    ctx.cookies.set(REQUEST_COOKIE, signRequestCookie(rid, Date.now()));
    const cookie = ctx.cookies.get(REQUEST_COOKIE)!;
    const first = await signInVia("A", "/home");
    expect(first.done.headers.get("location") ?? "").not.toMatch(/error=/);
    await become("anon");
    ctx.cookies.set(REQUEST_COOKIE, cookie);
    const second = await signInVia("A", "/home");
    expect(second.done.headers.get("location") ?? "").not.toMatch(/error=/);
    const c = app();
    const rows = (await c.execute("SELECT uid, account_id, status FROM users WHERE account_id = 'a-account'")).rows;
    const tokens = (await c.execute({ sql: "SELECT count(*) AS n FROM user_tokens WHERE uid = ?", args: [A] })).rows[0].n;
    c.close();
    expect(rows).toEqual([{ uid: A, account_id: "a-account", status: "active" }]);
    expect(tokens).toBe(1);
  });

  it("friend B with friend A's request cookie after A claimed: refused at the callback, no row, no token", async () => {
    const rid = await approvedRequestFor(A);
    const cookie = signRequestCookie(rid, Date.now());
    ctx.cookies.set(REQUEST_COOKIE, cookie);
    await signInVia("A", "/home");
    // B already has a row in the authz seed; drop it so B is an allowlisted account Rem has not approved.
    const c = app();
    await c.execute("DELETE FROM user_tokens WHERE uid = 'bbbbbbbbbbbb'");
    await c.execute("DELETE FROM users WHERE uid = 'bbbbbbbbbbbb'");
    await become("anon");
    ctx.cookies.set(REQUEST_COOKIE, cookie);
    const b = await signInVia("B", "/home");
    expect(b.done.headers.get("location") ?? "").toMatch(/error=/);
    const n = (await c.execute("SELECT count(*) AS n FROM users WHERE account_id = 'b-account'")).rows[0].n;
    c.close();
    expect(n).toBe(0);
  });
});
