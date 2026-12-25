// Lane 71733 (lane 71715's onboarding design, L3, §1.2-1.5): /join's form screen opens on the form
// with a help line under each field, the detail text after it; the waiting and approved screens
// show the address the cookie's own request asked with, and nobody else's.
// [Lane 72094, Dec 21, 2026: /join is a redirect to "/", whose two-field form and screens Rem chose
// (Dec 21, 12:42 AM), with no help lines, detail text or counter, and no address on any screen. The
// form-screen and per-screen copy checks went with /join's view; the waiting screen's "no address,
// never another request's" and the decoy check moved to lane72094-one-button-signup.test.ts. Kept
// here: requestState's own answer, the cookie's 14 days, and the no-valid-cookie case, now on "/".]
import { randomBytes } from "node:crypto";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createJoinRequest, requestState } from "@/lib/app-db";
import { REQUEST_COOKIE, requestCookieHeader, signRequestCookie, verifyRequestCookie } from "@/lib/request-cookie";
import { appTokenStore } from "@/lib/token-store-app";
import { ctx, resetContext } from "./authz-context";
import { freshAppDb, seedUser } from "./harness";
import { copy, ESCAPED, unescape } from "../copy-text";

vi.mock("@/app/(app)/actions", () => ({ login: async () => {} }));
vi.mock("next/headers", async () => (await import("./authz-context")).nextHeadersMock());
vi.mock("next/server", async (orig) => (await import("./authz-context")).nextServerMock(await orig()));

const text = (h: string) => h.replace(/<[^>]+>/g, "").replace(ESCAPED, unescape);

describe("the cookie's request, read for its holder (§1.3, §1.5)", () => {
  let db: ReturnType<typeof freshAppDb>;
  const SECRET = "test-auth-secret-0123456789";
  beforeEach(async () => {
    db = freshAppDb();
    resetContext();
    vi.stubEnv("TOKEN_KEYS", `v1:${randomBytes(32).toString("base64")}`);
    vi.stubEnv("SIGNUPS", "invite");
    vi.stubEnv("AUTH_SECRET", SECRET);
    vi.spyOn(console, "error").mockImplementation(() => {});
    await appTokenStore().get("aaaaaaaaaaaa" as never);
    await seedUser(db.raw(), { uid: "aaaaaaaaaaaa", status: "active", admin: true });
  });
  afterEach(() => {
    db.close();
    resetContext();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  const ask = async (email: string) => {
    const r = await createJoinRequest({ email, name: "", agreed: true, now: Date.now() });
    if (!r.ok) throw new Error(r.reason);
    return r.id;
  };
  // "/" as a browser back from Spotify's 403 reaches it (lane 72094).
  const page = async () =>
    text(renderToStaticMarkup((await (await import("@/app/page")).default({ searchParams: Promise.resolve({ from: "spotify" }) })) as ReactElement));

  it("requestState answers the state and the address of the request it is given, and only that one", async () => {
    const a = await ask("jo@example.com");
    const b = await ask("sam@example.com");
    expect(await requestState(a)).toEqual({ state: "pending", email: "jo@example.com" });
    expect(await requestState(b)).toEqual({ state: "pending", email: "sam@example.com" });
    expect(await requestState("zzzzzzzzzzzz")).toBeNull();
  });

  it("no cookie, an expired one, or one signed under another secret: the form, and no address at all", async () => {
    const a = await ask("jo@example.com");
    const cookies = [
      null,
      signRequestCookie(a, Date.now() - 400 * 86_400_000),
      signRequestCookie(a, Date.now(), "another-secret-0123456789"),
    ];
    for (const c of cookies) {
      resetContext();
      if (c) ctx.cookies.set(REQUEST_COOKIE, c);
      const h = await page();
      expect(h).toContain(copy("T9"));
      expect(h).not.toContain(copy("T10"));
      expect(h).not.toContain("jo@example.com");
    }
  });
});

describe("the request cookie lasts 14 days, a waiting request's life (§5 item 5)", () => {
  const S = "test-auth-secret-0123456789";
  const DAY = 86_400_000;
  const T0 = Date.UTC(2026, 11, 19, 12);
  it("verifies on day 13 and fails on day 15", () => {
    const c = signRequestCookie("abcdefghijkl", T0, S);
    expect(verifyRequestCookie(c, T0 + 13 * DAY, S)).toBe("abcdefghijkl");
    expect(verifyRequestCookie(c, T0 + 15 * DAY, S)).toBeNull();
  });
  it("the browser keeps it 14 days (Max-Age)", () => {
    vi.stubEnv("AUTH_SECRET", S);
    expect(requestCookieHeader("abcdefghijkl", T0, true)).toContain(`Max-Age=${14 * 86_400};`);
    vi.unstubAllEnvs();
  });
});
