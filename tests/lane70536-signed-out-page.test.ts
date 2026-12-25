// Lane 70536, finding 70461-1 (audit 70461, RULINGS.md Oct 15 1:33 PM, decision 19 revised again): "the page after
// it says so plainly, with how to resume (sign in again)". Log out used to land on a bare /login, which never says
// that recording stopped. Log out now lands on /signed-out, a public page with no session read that says recording
// stopped and links to /login. The repo has no test DOM, so the page renders with renderToStaticMarkup, as
// tests/legal-pages.test.ts does.
//
// The page claims only what Log out does at main: actions.ts deletes the signed-in user's token row (db.ts
// clearSpotifyTokens), which stops the cron's capture. It does not claim "every browser": a cookie that still
// carries a grant moves it back into the store on its next request (auth.ts's migration, finding 70461-3, open).
// Lane 71710 (converge): production's Log out reads the session and awaits account.ts logOutFrom, which ends every
// browser and the capture, so its page says "every browser" and this file now expects it.
import { existsSync } from "node:fs";
import { logoutForm } from "./page-user";
import path from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { copy, ESCAPED, html as escaped, re, unescape } from "./copy-text";

const h = vi.hoisted(() => ({
  signOut: vi.fn(async (_opts?: { redirectTo?: string }) => {}),
  // Lane 71786 F8 (land 71758): the page reads the session to send a signed-in browser to /home; none here.
  auth: vi.fn(async () => null),
  after: [] as Array<() => unknown>,
}));

vi.mock("next/server", () => ({ after: (fn: () => unknown) => void h.after.push(fn) }));
const acct = vi.hoisted(() => ({ logOutFrom: vi.fn(async (_g: unknown) => {}) }));
vi.mock("@/lib/account", async (orig) => ({ ...(await orig<typeof import("@/lib/account")>()), logOutFrom: acct.logOutFrom }));
vi.mock("@/lib/require-user", async () => {
  const { ownerUid } = await import("./owner-store");
  return { requireActionUser: async () => ({ uid: ownerUid(), admin: true }) };
});
vi.mock("@/lib/auth", () => ({
  auth: h.auth,
  signIn: async () => {},
  signOut: h.signOut,
  spotifyAccessTokenFor: async () => null,
  readSpotifyAccessToken: async () => null,
  getValidAccessTokenFor: async () => null,
}));

const APP = path.resolve(__dirname, "../src/app");

describe("70461-1: Log out lands on a page that says recording stopped", () => {
  it("logout signs out to /signed-out, not a bare /login", async () => {
    const { logout } = await import("@/app/(app)/actions");
    const { ownerUid } = await import("./owner-store");
    h.auth.mockImplementationOnce(async () => ({ user: {}, uid: ownerUid(), admin: true, expires: "2099-01-01" }) as never);
    await logout(logoutForm());
    expect(h.signOut).toHaveBeenCalledTimes(1);
    expect(h.signOut.mock.calls[0][0]).toEqual({ redirectTo: "/signed-out" });
    // What stops capture ran first, awaited (production's account.ts logOutFrom; main queued a row delete in after()).
    expect(acct.logOutFrom).toHaveBeenCalledTimes(1);
    expect(acct.logOutFrom.mock.invocationCallOrder[0]).toBeLessThan(h.signOut.mock.invocationCallOrder[0]);
    h.auth.mockClear();
  });

  it("the page lives outside the (app) group, whose layout redirects anyone without a session", () => {
    expect(existsSync(path.join(APP, "(auth)/signed-out/page.tsx"))).toBe(true);
    expect(existsSync(path.join(APP, "(app)/signed-out"))).toBe(false);
  });

  it("renders with no session, says recording stopped, and links to /login", async () => {
    const { default: SignedOutPage } = await import("@/app/(auth)/signed-out/page");
    const html = renderToStaticMarkup(await SignedOutPage());
    const text = html.replace(/<[^>]+>/g, "").replace(ESCAPED, unescape).replace(/\s+/g, " ");

    expect(text).toContain(copy("AC2"));
    expect(html).toMatch(new RegExp(String.raw`<a[^>]*href="/login"[^>]*>${re(escaped(copy("AC4")))}</a>`));
    expect(text).toContain(copy("AC5"));
    // Log out still ends every browser (see the header); Rem dropped the words "on every browser" from
    // the page (lane 72724, Dec 23).
    expect(text).not.toContain("every browser");
    expect(h.auth).toHaveBeenCalled();
  });
});
