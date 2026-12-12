// Lane 70536, finding 70461-1 (audit 70461, RULINGS.md Oct 15 1:33 PM, decision 19 revised again): "the page after
// it says so plainly, with how to resume (sign in again)". Log out used to land on a bare /login, which never says
// that recording stopped. Log out now lands on /signed-out, a public page with no session read that says recording
// stopped and links to /login. The repo has no test DOM, so the page renders with renderToStaticMarkup, as
// tests/legal-pages.test.ts does.
//
// The page claims only what Log out does at main: actions.ts deletes the signed-in user's token row (db.ts
// clearSpotifyTokens), which stops the cron's capture. It does not claim "every browser": a cookie that still
// carries a grant moves it back into the store on its next request (auth.ts's migration, finding 70461-3, open).
import { existsSync } from "node:fs";
import path from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  signOut: vi.fn(async (_opts?: { redirectTo?: string }) => {}),
  auth: vi.fn(async () => {
    throw new Error("the signed-out page called auth()");
  }),
  after: [] as Array<() => unknown>,
}));

vi.mock("next/server", () => ({ after: (fn: () => unknown) => void h.after.push(fn) }));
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
    await logout();
    expect(h.signOut).toHaveBeenCalledTimes(1);
    expect(h.signOut.mock.calls[0][0]).toEqual({ redirectTo: "/signed-out" });
    // The token row delete that stops capture is still queued (actions.ts after()).
    expect(h.after).toHaveLength(1);
  });

  it("the page lives outside the (app) group, whose layout redirects anyone without a session", () => {
    expect(existsSync(path.join(APP, "(auth)/signed-out/page.tsx"))).toBe(true);
    expect(existsSync(path.join(APP, "(app)/signed-out"))).toBe(false);
  });

  it("renders with no session, says recording stopped, and links to /login", async () => {
    const { default: SignedOutPage } = await import("@/app/(auth)/signed-out/page");
    const html = renderToStaticMarkup(createElement(SignedOutPage));
    const text = html.replace(/<[^>]+>/g, "").replace(/&#x27;|&apos;/g, "'").replace(/\s+/g, " ");

    expect(text).toContain("stopped recording your listening history");
    expect(html).toMatch(/<a[^>]*href="\/login"[^>]*>sign in<\/a>/);
    expect(text).toContain("Your history so far is kept");
    // Not true at main while 70461-3 is open (see the header).
    expect(text).not.toContain("every browser");
    expect(h.auth).not.toHaveBeenCalled();
  });
});
