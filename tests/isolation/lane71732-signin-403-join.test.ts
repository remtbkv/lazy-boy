// Lane 71732, L1 of lane 71715's onboarding design (sections 2 and 3.7): Spotify's /v1/me 403 at
// sign-in. A browser holding a valid request cookie lands on /join?error=spotify, where its request
// stands, worded by that request's state; a browser without one lands on /login as before. The 403
// returns before the claim, so the invite stays unclaimed and the same join link connects once Rem
// adds the account in Spotify's User Management.
// [Lane 72094, Dec 21, 2026: the 403 lands on "/?from=spotify", cookie or not (/login under
// SIGNUPS=owner), and "/" shows what /join?error=spotify showed.]
import { randomBytes } from "node:crypto";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/app/(app)/actions", () => ({ login: async () => {} }));
vi.mock("next/headers", async () => (await import("./authz-context")).nextHeadersMock());
vi.mock("next/server", async (orig) => (await import("./authz-context")).nextServerMock(await orig()));
// "/"'s waiting screen polls through the app router, which a static render does not mount.
vi.mock("next/navigation", async (orig) => ({ ...(await orig<typeof import("next/navigation")>()), useRouter: () => ({ refresh() {} }) }));

import { ctx, resetContext } from "./authz-context";
import { freshAppDb, seedApprovedInvite, seedUser } from "./harness";
import { joinTokenHash, REQUEST_COOKIE, signRequestCookie } from "@/lib/request-cookie";
import { SPOTIFY_NOT_REGISTERED, SPOTIFY_UNAVAILABLE } from "@/lib/spotify/userinfo";
import { appTokenStore } from "@/lib/token-store-app";

const NOW = Date.now();
let db: ReturnType<typeof freshAppDb>;
const q = async (sql: string, args: Record<string, string | number> = {}) => (await db.raw().execute({ sql, args })).rows;

// Lane 72094 review: the 403 after an approval names both causes (Spotify's list not updated yet, or
// another address), since invite.mjs approves before Rem adds the account there.
const APPROVED_403 =
  "You're approved, but Spotify hasn't let this account in yet. Try Connect Spotify again in a few minutes. " +
  "If you typed a different e-mail than your Spotify account uses, send the right one below.";
// Lane 72094: Rem's waiting heading (Dec 21, 12:32 AM).
const WAITING = "Request sent for app access!";

beforeEach(async () => {
  resetContext();
  db = freshAppDb();
  vi.stubEnv("TOKEN_KEYS", `v1:${randomBytes(32).toString("base64")}`);
  vi.stubEnv("SIGNUPS", "invite");
  vi.stubEnv("AUTH_SECRET", "test-auth-secret-0123456789");
  vi.spyOn(console, "error").mockImplementation(() => {});
  await appTokenStore().get("aaaaaaaaaaaa" as never);
  await seedUser(db.raw(), { uid: "aaaaaaaaaaaa", status: "active", admin: true });
});
afterEach(() => {
  db.close();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const decide = async (profile: Record<string, unknown> | undefined) => (await import("@/lib/auth")).signInDecision(profile);
const notRegistered = { id: SPOTIFY_NOT_REGISTERED };

async function requestFromForm(email = "jo%40example.com"): Promise<string> {
  const { POST } = await import("@/app/api/join/route");
  const r = await POST(
    new Request("https://lazy.example/api/join", {
      method: "POST",
      body: `email=${email}&name=&agree=on`,
      headers: { "content-type": "application/x-www-form-urlencoded" },
    }),
  );
  const header = r.headers.get("set-cookie");
  if (header) ctx.cookies.set(REQUEST_COOKIE, header.split(";")[0].slice(REQUEST_COOKIE.length + 1));
  const [{ id }] = await q("SELECT id FROM requests");
  return String(id);
}

// Lane 72094 (Rem, Dec 21): the 403 lands on "/" with or without a request cookie, and "/" shows
// the form or where the cookie's request stands (lane72094-one-button-signup.test.ts); /login's
// line is left for SIGNUPS=owner.
describe("signInDecision on Spotify's 403", () => {
  it("with a valid request cookie: /?from=spotify", async () => {
    await requestFromForm();
    expect(ctx.cookies.has(REQUEST_COOKIE)).toBe(true);
    expect(await decide(notRegistered)).toBe("/?from=spotify");
  });

  it("without one, or with one that is altered, expired or unsigned: /?from=spotify too; /login?error=SpotifyNotRegistered under owner", async () => {
    expect(await decide(notRegistered)).toBe("/?from=spotify");
    const rid = await requestFromForm();
    const good = ctx.cookies.get(REQUEST_COOKIE)!;
    ctx.cookies.set(REQUEST_COOKIE, `${good.slice(0, -2)}xx`);
    expect(await decide(notRegistered)).toBe("/?from=spotify");
    // Past the 14-day life 71733 gave the cookie.
    ctx.cookies.set(REQUEST_COOKIE, signRequestCookie(rid, NOW - 15 * 86_400_000));
    expect(await decide(notRegistered)).toBe("/?from=spotify");
    ctx.cookies.set(REQUEST_COOKIE, `v1.${rid}.9999999999.x`);
    expect(await decide(notRegistered)).toBe("/?from=spotify");
    vi.stubEnv("SIGNUPS", "owner");
    expect(await decide(notRegistered)).toBe("/login?error=SpotifyNotRegistered");
  });

  it("Spotify not answering still lands on /login, cookie or not", async () => {
    await requestFromForm();
    expect(await decide({ id: SPOTIFY_UNAVAILABLE })).toBe("/login?error=SpotifyUnavailable");
  });

  it("leaves the invite unclaimed, and the same join link connects once Spotify lets the account in", async () => {
    const rid = await requestFromForm();
    await seedApprovedInvite(db.raw(), { rid, uid: "xxxxxxxxxxxx", invitedAt: NOW - 1000 });
    const token = randomBytes(32).toString("base64url");
    await q("UPDATE requests SET join_hash = :h", { h: joinTokenHash(token) });
    const { GET } = await import("@/app/api/join/link/route");
    const openLink = async () => {
      const r = await GET(new Request(`https://lazy.example/api/join/link?t=${token}`));
      const header = r.headers.get("set-cookie");
      if (header) ctx.cookies.set(REQUEST_COOKIE, header.split(";")[0].slice(REQUEST_COOKIE.length + 1));
      return r.headers.get("location");
    };

    // Another browser: no cookie until the link sets one.
    ctx.cookies.delete(REQUEST_COOKIE);
    expect(await openLink()).toBe("/join");
    expect(await decide(notRegistered)).toBe("/?from=spotify");
    expect(await q("SELECT status, account_id FROM users WHERE uid = 'xxxxxxxxxxxx'")).toEqual([{ status: "invited", account_id: null }]);
    expect(await q("SELECT status FROM requests WHERE id = :rid", { rid })).toEqual([{ status: "approved" }]);

    // Rem adds the e-mail in User Management; the friend opens the same link again and connects.
    ctx.cookies.delete(REQUEST_COOKIE);
    expect(await openLink()).toBe("/join");
    expect(await decide({ id: "sp-jo", account_id: "acct-jo" })).toBe(true);
    expect(await q("SELECT status, account_id FROM users WHERE uid = 'xxxxxxxxxxxx'")).toEqual([{ status: "active", account_id: "acct-jo" }]);
    expect(await q("SELECT status FROM requests WHERE id = :rid", { rid })).toEqual([{ status: "claimed" }]);
  });
});

// Lane 72094: "/?from=spotify" shows what "/join?error=spotify" did, in Rem's screens: the approved
// request's e-mail line above Connect Spotify; a waiting request's waiting lines (on plain "/"); a
// gone request's form; and the join link's line.
describe("/?from=spotify, by where the cookie's request stands", () => {
  const text = async (search: Record<string, string>) => {
    const { default: Root } = await import("@/app/page");
    try {
      return renderToStaticMarkup(await Root({ searchParams: Promise.resolve(search) }))
        .replace(/<script[\s\S]*?<\/script>/g, "")
        .replace(/<[^>]+>/g, " ")
        .replace(/&#x27;/g, "'");
    } catch (e) {
      const digest = String((e as { digest?: unknown })?.digest);
      if (!digest.startsWith("NEXT_REDIRECT")) throw e;
      return `→ ${digest.split(";")[2]}`;
    }
  };

  it("approved: the not-let-in-yet line, above Connect Spotify", async () => {
    const rid = await requestFromForm();
    await seedApprovedInvite(db.raw(), { rid, uid: "xxxxxxxxxxxx", invitedAt: NOW - 1000 });
    const t = await text({ from: "spotify" });
    expect(t).toContain(APPROVED_403);
    expect(t.indexOf(APPROVED_403)).toBeLessThan(t.indexOf("Connect Spotify"));
  });
  it("waiting: the waiting lines, on plain /", async () => {
    await requestFromForm();
    expect(await text({ from: "spotify" })).toBe("→ /");
    const t = await text({});
    expect(t).toContain(WAITING);
    expect(t).not.toContain(APPROVED_403);
  });
  it("a cookie whose request is gone: the form", async () => {
    await requestFromForm();
    await q("DELETE FROM requests");
    const t = await text({ from: "spotify" });
    expect(t).toContain("Send request");
    expect(t).not.toContain(WAITING);
  });
  // An address that already asked gets no line of its own on land: POST /api/join answers it as a
  // new request (lane 71760, 71724 F3), so section 2's duplicate line has no page to show on.
  it("a link old or used: section 2's line", async () => {
    expect(await text({ error: "link" })).toContain(
      "That link has expired or was already used. If you've connected before, sign in. Otherwise ask Rem for a new one.",
    );
  });
});
