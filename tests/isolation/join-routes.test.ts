// /join, its POST and the join link (RULINGS Oct 15 12:46 PM; FASTPATH.md §5): the form stores a
// request and leaves a signed request cookie for that request only; the link Rem sends sets the
// same cookie while its invite is open; a failure sets nothing. The page shows a cookie's holder
// where their request stands and nothing about anyone else's.
import { randomBytes } from "node:crypto";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { joinTokenHash, REQUEST_COOKIE, verifyRequestCookie } from "@/lib/request-cookie";
import { appTokenStore } from "@/lib/token-store-app";
import { JOIN_PENDING_CAP } from "@/lib/app-db";
import { expectShutJoinReadsNothing, freshAppDb, seedApprovedInvite, seedUser } from "./harness";
import { copy, html as escaped } from "../copy-text";

vi.mock("@/app/(app)/actions", () => ({ login: async () => {} }));
vi.mock("next/headers", async () => (await import("./authz-context")).nextHeadersMock());
vi.mock("next/server", async (orig) => (await import("./authz-context")).nextServerMock(await orig()));

const NOW = Date.now();
let db: ReturnType<typeof freshAppDb>;
const q = async (sql: string, args: Record<string, string | number> = {}) => (await db.raw().execute({ sql, args })).rows;

beforeEach(async () => {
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

const post = async (body: string, url = "https://lazy.example/api/join") => {
  const { POST } = await import("@/app/api/join/route");
  return POST(new Request(url, { method: "POST", body, headers: { "content-type": "application/x-www-form-urlencoded" } }));
};
const cookieOf = (r: Response) => {
  const c = r.headers.get("set-cookie");
  return c ? c.split(";")[0].slice(REQUEST_COOKIE.length + 1) : null;
};

describe("POST /api/join", () => {
  it("stores the request and leaves a signed, HttpOnly, Lax, Secure cookie naming it", async () => {
    const r = await post("email=x%40example.com&name=&agree=on");
    expect(r.status).toBe(303);
    expect(r.headers.get("location")).toBe("/join");
    const header = r.headers.get("set-cookie")!;
    expect(header).toMatch(/HttpOnly/);
    expect(header).toMatch(/SameSite=Lax/);
    expect(header).toMatch(/Secure/);
    const rid = verifyRequestCookie(cookieOf(r), NOW + 1000);
    expect((await q("SELECT id, email FROM requests"))[0]).toEqual({ id: rid, email: "x@example.com" });
  });

  it("a refusal sets no cookie and says why", async () => {
    const no = await post("email=x%40example.com");
    expect(no.headers.get("location")).toBe("/join?error=terms");
    expect(no.headers.get("set-cookie")).toBeNull();
    vi.stubEnv("SIGNUPS", "owner");
    const shut = await post("email=y%40example.com&agree=on");
    expect(shut.headers.get("location")).toBe("/join?error=closed");
    expect(shut.headers.get("set-cookie")).toBeNull();
    expect(await q("SELECT count(*) AS n FROM requests")).toEqual([{ n: 0 }]);
  });

  it("refuses a body over 4 KB before parsing it", async () => {
    const r = await post(`email=x%40example.com&agree=on&name=${"n".repeat(5000)}`);
    expect(r.headers.get("set-cookie")).toBeNull();
    expect(await q("SELECT count(*) AS n FROM requests")).toEqual([{ n: 0 }]);
  });
});

describe("GET /api/join/link", () => {
  const link = async (t: string) => {
    const { GET } = await import("@/app/api/join/link/route");
    return GET(new Request(`https://lazy.example/api/join/link?t=${t}`));
  };

  it("sets the request cookie for the approved request whose token it carries, while the invite is open", async () => {
    await post("email=x%40example.com&agree=on");
    const [{ id }] = await q("SELECT id FROM requests");
    await seedApprovedInvite(db.raw(), { rid: String(id), uid: "xxxxxxxxxxxx", invitedAt: NOW - 1000 });
    const token = randomBytes(32).toString("base64url");
    await q("UPDATE requests SET join_hash = :h", { h: joinTokenHash(token) });
    const r = await link(token);
    expect(r.headers.get("location")).toBe("/join");
    expect(verifyRequestCookie(cookieOf(r), NOW + 1000)).toBe(id);

    // A wrong token, a claimed invite, an expired invite: no cookie.
    expect((await link(randomBytes(32).toString("base64url"))).headers.get("set-cookie")).toBeNull();
    expect((await link("short")).headers.get("set-cookie")).toBeNull();
    await q("UPDATE users SET invited_at = :t WHERE uid = 'xxxxxxxxxxxx'", { t: NOW - 15 * 86_400_000 });
    expect((await link(token)).headers.get("set-cookie")).toBeNull();
    await q("UPDATE users SET invited_at = :t, status = 'active', account_id = 'acct-x' WHERE uid = 'xxxxxxxxxxxx'", { t: NOW });
    expect((await link(token)).headers.get("location")).toBe("/join?error=link");
  });
});

// Lane 72094 (Rem, Dec 21): /join is a redirect to "/", which holds the request form and the request's
// state (lane72094-one-button-signup.test.ts). Of this block's checks of the old /join view, these hold
// on the new pages. Gone with that view, by Rem's choice of a two-field form: PLAN §12.6's "what a
// friend gets" text, the terms checkbox (the /login consent line covers the request), the "N of 6
// spots taken" counter and its store read, and /join's closed notice (under SIGNUPS=owner "/" sends
// everyone on to /home, reading nothing).
describe("/join and / (lane 72094)", () => {
  const outcome = async (fn: () => Promise<unknown>): Promise<{ to: string } | { html: string }> => {
    try {
      return { html: renderToStaticMarkup((await fn()) as ReactElement) };
    } catch (e) {
      const digest = String((e as { digest?: unknown })?.digest);
      if (!digest.startsWith("NEXT_REDIRECT")) throw e;
      return { to: digest.split(";")[2] };
    }
  };
  const join = (search: Record<string, string> = {}) =>
    outcome(async () => (await import("@/app/(auth)/join/page")).default({ searchParams: Promise.resolve(search) }));
  const home = (search: Record<string, string> = {}) =>
    outcome(async () => (await import("@/app/page")).default({ searchParams: Promise.resolve(search) }));

  it("/join sends every visitor to /, a form refusal's code along", async () => {
    expect(await join()).toEqual({ to: "/" });
    expect(await join({ error: "waiting" })).toEqual({ to: "/?error=waiting" });
  });
  it("under SIGNUPS=owner neither page sends the app database anything", async () => {
    await expectShutJoinReadsNothing(() => join());
    await expectShutJoinReadsNothing(() => home({ from: "spotify" }));
  });
  it("the form posts to /api/join, its acceptance included, with the e-mail required", async () => {
    const out = await home({ from: "spotify" });
    const html = "html" in out ? out.html : "";
    const form = html.match(/<form[^>]*action="\/api\/join"[^>]*>/)?.[0] ?? "";
    expect(form).toMatch(/method="post"/i);
    expect(html).toMatch(/<input type="email" required=""[^>]*name="email"/);
    expect(html).toContain('<input type="hidden" name="agree" value="on"/>');
  });
  it("a queue of waiting requests is never called full while places are free", async () => {
    for (let i = 0; i < JOIN_PENDING_CAP; i++) {
      await q("INSERT INTO requests (id, email, name, status, created_at, status_at, terms_version) VALUES (:id, :e, 'A friend', 'pending', 0, 0, 't')", {
        id: `req${i}`,
        e: `p${i}@example.com`,
      });
    }
    const r = await post("email=x%40example.com&agree=on");
    const error = new URLSearchParams(r.headers.get("location")!.split("?")[1]).get("error")!;
    expect(await join({ error })).toEqual({ to: `/?error=${error}` });
    const out = await home({ error });
    const html = ("html" in out ? out.html : "").replace(/<[^>]+>/g, "");
    expect(html).not.toMatch(/full/i);
    expect(html).toContain(escaped(copy("T18")));
  });
});
