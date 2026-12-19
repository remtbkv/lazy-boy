// Lane 71733 (lane 71715's onboarding design, L3, §1.2-1.5): /join's form screen opens on the form
// with a help line under each field, the detail text after it; the waiting and approved screens
// show the address the cookie's own request asked with, and nobody else's.
import { randomBytes } from "node:crypto";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createJoinRequest, requestState } from "@/lib/app-db";
import { decoyRequestCookieHeader, REQUEST_COOKIE, requestCookieHeader, signRequestCookie, verifyRequestCookie } from "@/lib/request-cookie";
import { appTokenStore } from "@/lib/token-store-app";
import { ctx, resetContext } from "./authz-context";
import { freshAppDb, seedApprovedInvite, seedUser } from "./harness";

vi.mock("@/app/(app)/actions", () => ({ login: async () => {} }));
vi.mock("next/headers", async () => (await import("./authz-context")).nextHeadersMock());

const html = async (p: Record<string, unknown>) => {
  const { JoinView } = await import("@/app/(auth)/join/join-view");
  return renderToStaticMarkup(createElement(JoinView, { state: null, ...p } as never));
};
const text = (h: string) => h.replace(/<[^>]+>/g, "").replace(/&#x27;/g, "'");

describe("/join's form screen (§1.2)", () => {
  it("the intro line, then the form, then the counter, then the detail text", async () => {
    const h = text(await html({ held: 2 }));
    const at = (s: string) => {
      const i = h.indexOf(s);
      expect(i, s).toBeGreaterThanOrEqual(0);
      return i;
    };
    const intro = at("Lazy Boy keeps your Spotify listening history and tidies your playlists. It's Rem's app, with room for five friends.");
    const email = at("Your Spotify e-mail");
    const button = at("Ask to join");
    const counter = at("2 of 6 spots taken");
    const detail = at("What works:");
    expect(intro).toBeLessThan(email);
    expect(email).toBeLessThan(button);
    expect(button).toBeLessThan(counter);
    expect(counter).toBeLessThan(detail);
    expect(at("What can be lost:")).toBeGreaterThan(button);
  });

  it("each field carries its help line, tied to the input", async () => {
    const h = await html({});
    expect(text(h)).toContain("The one you log in to Spotify with. Not sure? Check spotify.com/account.");
    expect(text(h)).toContain("So Rem knows who's asking.");
    const input = (name: string) => h.match(new RegExp(`<input[^>]*name="${name}"[^>]*>`))?.[0] ?? "";
    expect(input("email")).toContain('aria-describedby="join-email-help"');
    expect(input("name")).toContain('aria-describedby="join-name-help"');
    expect(h).toMatch(/id="join-email-help"[^>]*>The one you log in to Spotify with/);
    expect(h).toMatch(/id="join-name-help"[^>]*>So Rem knows who/);
  });

  it("no intro line or help line where there is no form", async () => {
    for (const p of [{ closed: true }, { state: "pending" }, { state: "approved" }]) {
      const h = text(await html(p));
      expect(h).not.toContain("room for five friends");
      expect(h).not.toContain("spotify.com/account");
    }
  });
});

describe("/join's waiting and approved screens (§1.3, §1.5)", () => {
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
  const page = async () =>
    text(renderToStaticMarkup(await (await import("@/app/(auth)/join/page")).default({ searchParams: Promise.resolve({}) })));

  it("requestState answers the state and the address of the request it is given, and only that one", async () => {
    const a = await ask("jo@example.com");
    const b = await ask("sam@example.com");
    expect(await requestState(a)).toEqual({ state: "pending", email: "jo@example.com" });
    expect(await requestState(b)).toEqual({ state: "pending", email: "sam@example.com" });
    expect(await requestState("zzzzzzzzzzzz")).toBeNull();
  });

  // Land (71758): the waiting screen names no address, since a decoy (71724 F3) has none and the
  // line would tell a stranger that an address had asked before. The approved screen names it.
  it("waiting: the cookie's holder sees the copy, no address, never another request's", async () => {
    const a = await ask("jo@example.com");
    await ask("sam@example.com");
    ctx.cookies.set(REQUEST_COOKIE, signRequestCookie(a, Date.now()));
    const h = await page();
    expect(h).toContain(
      "You're on the list. Rem approves each person himself, so give it a day or two. Come back to this page on this device: it shows Connect Spotify once you're in. You can close it now.",
    );
    expect(h).not.toContain("jo@example.com");
    expect(h).not.toContain("sam@example.com");
    expect(h).not.toContain("Ask to join");
  });

  it("waiting: a decoy cookie (an address that already asked) and a real request's render the same page", async () => {
    const a = await ask("jo@example.com");
    ctx.cookies.set(REQUEST_COOKIE, signRequestCookie(a, Date.now()));
    const real = await page();
    const decoy = decoyRequestCookieHeader(Date.now(), false).split(";")[0].slice(REQUEST_COOKIE.length + 1);
    ctx.cookies.set(REQUEST_COOKIE, decoy);
    expect(await page()).toBe(real);
  });

  it("approved: the copy names the address to connect with", async () => {
    const a = await ask("jo@example.com");
    await seedApprovedInvite(db.raw(), { rid: a, uid: "xxxxxxxxxxxx", invitedAt: Date.now() - 1000 });
    ctx.cookies.set(REQUEST_COOKIE, signRequestCookie(a, Date.now()));
    const h = await page();
    expect(h).toContain("You're in. Connect the Spotify account that uses jo@example.com.");
    expect(h).toContain("Connect Spotify");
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
      expect(h).toContain("Ask to join");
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
