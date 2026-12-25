// Lane 70537, finding 70461-2: a dead Spotify grant was a silent redirect to /login. RULINGS.md,
// Oct 15 1:17 PM, decision 20 revised: "A session whose Spotify grant has died shows a short,
// helpful error saying what happened and what to do, then the sign-in page; never a silent
// redirect." The gate marks a session carrying `error` (auth.ts sets it only when the token row
// is gone: never written, cleared by Log out, or cleared after a terminal refresh) as a dead
// grant; requirePageUser sends that one to /reconnect and every other refusal to /login. Routes
// and actions answer a dead grant exactly as before.
//
// Real chain: session-gate.ts, require-user.ts, the /reconnect page. Stubbed: auth() (the
// session), redirect, and the login action the page's form posts to.
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { copy, html as escaped, re } from "./copy-text";

const state = vi.hoisted(() => ({ session: null as null | Record<string, unknown>, authCalls: 0 }));
vi.mock("@/lib/auth", () => ({
  auth: async () => {
    state.authCalls++;
    return state.session;
  },
}));
vi.mock("next/navigation", () => ({
  redirect: (to: string) => {
    throw new Error(`REDIRECT ${to}`);
  },
}));
vi.mock("@/app/(app)/actions", () => ({ login: async () => {} }));
// Lane 72094: a refused page reads the request cookie (a browser waiting to be let in goes to "/");
// this browser holds none.
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => undefined }) }));

const { gateFromSession } = await import("@/lib/session-gate");
const { requirePageUser, requireRouteUser, requireActionUser } = await import("@/lib/require-user");

const UID = "aaaaaaaaaaaa";
const deadGrant = { user: {}, expires: "", uid: UID, admin: true, error: "RefreshAccessTokenError" as const };

beforeEach(() => {
  state.session = null;
  state.authCalls = 0;
});

describe("gateFromSession marks a dead grant", () => {
  it("a session with `error` is refused with deadGrant: true", () => {
    expect(gateFromSession(deadGrant)).toEqual({ kind: "refused", deadGrant: true });
  });

  it("a malformed uid stays a plain refusal, with or without `error`", () => {
    const bad = gateFromSession({ user: {}, expires: "", uid: "not-a-uid" });
    expect(bad).toEqual({ kind: "refused" });
    expect("deadGrant" in bad).toBe(false);
    const badWithError = gateFromSession({ user: {}, expires: "", uid: "not-a-uid", error: "RefreshAccessTokenError" });
    expect(badWithError).toEqual({ kind: "refused" });
    expect("deadGrant" in badWithError).toBe(false);
    const none = gateFromSession(null);
    expect("deadGrant" in none).toBe(false);
  });
});

describe("requirePageUser: a dead grant goes to /reconnect, any other refusal to /login", () => {
  it("dead grant → /reconnect", async () => {
    state.session = deadGrant;
    await expect(requirePageUser()).rejects.toThrow(/^REDIRECT \/reconnect$/);
  });

  it("no session → /login", async () => {
    await expect(requirePageUser()).rejects.toThrow(/^REDIRECT \/login$/);
  });

  it("malformed uid → /login", async () => {
    state.session = { user: {}, expires: "", uid: "not-a-uid" };
    await expect(requirePageUser()).rejects.toThrow(/^REDIRECT \/login$/);
  });

  it("routes and actions answer a dead grant as before: 401 with the signed-out marker, Not authenticated", async () => {
    state.session = deadGrant;
    const r = (await requireRouteUser()) as Response;
    expect(r.status).toBe(401);
    expect(r.headers.get("x-lb-signed-out")).toBe("1");
    expect(await r.json()).toEqual({ error: "unauthorized" });
    expect(await requireActionUser()).toEqual({ ok: false, error: copy("ER16") });
  });
});

describe("/reconnect says what happened and what to do, then offers the sign-in", () => {
  // Lane 72724 (Rem, Dec 23): one row, Connect Spotify, and no note about removing Lazy Boy at Spotify.
  // The dated row is lane72724-reconnect-line.test.ts's; with no session there is no time to name.
  it("renders signed out, and every sentence is the reviewed text", async () => {
    const { default: Reconnect } = await import("@/app/(auth)/reconnect/page");
    const html = renderToStaticMarkup(await Reconnect());
    expect(state.authCalls).toBe(1);
    expect(html).toContain("<h1");
    expect(html).toContain(escaped(copy("AC6")));
    expect(html).toContain(escaped(copy("AC7")));
    expect(html).not.toContain("your last 50");
    // the sign-in: a form posting to the login action, with one submit button
    expect(html).toMatch(new RegExp(String.raw`<form[^>]*>[\s\S]*<button[^>]*type="submit"[^>]*>${re(escaped(copy("AC9")))}</button>[\s\S]*</form>`));
    expect(html).not.toContain("four days");
  });
});
