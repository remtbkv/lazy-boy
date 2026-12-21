// Lane 71775: Spotify's 403 at the first sign-in of a request the approver approved. The approval
// comes only after the typed address is on Spotify's User Management list, so /v1/me's 403 then
// means the account signing in uses another address: /join says "The e-mail you typed doesn't
// match your Spotify account" and offers the request form again, and a second request with the
// right address replaces the browser's request cookie. The 403 returns before the claim
// (lane 71732's signInDecision), so the invite stays unclaimed.
// [Lane 72094: the same screen is on "/" (?from=spotify) now; it no longer names the address.]
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/app/(app)/actions", () => ({ login: async () => {} }));
vi.mock("next/headers", async () => (await import("./authz-context")).nextHeadersMock());
vi.mock("next/server", async (orig) => (await import("./authz-context")).nextServerMock(await orig()));
// "/"'s waiting screen polls through the app router, which a static render does not mount.
vi.mock("next/navigation", async (orig) => ({ ...(await orig<typeof import("next/navigation")>()), useRouter: () => ({ refresh() {} }) }));
// Counts the request reads, unchanged otherwise (review of 3fff16ee: a duplicate cost one more).
const reads = vi.hoisted(() => ({ n: 0 }));
vi.mock("@/lib/app-db", async (orig) => {
  const m = await orig<typeof import("@/lib/app-db")>();
  return { ...m, requestState: (id: string) => (reads.n++, m.requestState(id)) };
});

import { ctx, resetContext } from "./authz-context";
import { useUserFiles } from "./user-dbs";
import { REQUEST_COOKIE } from "@/lib/request-cookie";
import { SPOTIFY_NOT_REGISTERED } from "@/lib/spotify/userinfo";

vi.setConfig({ testTimeout: 120_000 });

const SECRET = "approver-test-secret-0123456789abcdef";
const MISMATCH = "Spotify hasn't let this account in yet.";

beforeEach(async () => {
  resetContext();
  useUserFiles();
  vi.stubEnv("SIGNUPS", "invite");
  vi.stubEnv("AUTH_SECRET", "test-auth-secret-0123456789");
  vi.stubEnv("APPROVER_SECRET", SECRET);
  // Lane 71796: the moves below include Rem's rem_ok, which the secret carries under the e-mail channel only.
  vi.stubEnv("APPROVAL_CHANNEL", "email");
  vi.spyOn(console, "info").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

/** The form's POST, as the friend's browser sends it; the cookie it sets lands in this browser. */
async function ask(email: string): Promise<string | null> {
  const { POST } = await import("@/app/api/join/route");
  const r = await POST(
    new Request("https://lazy.example/api/join", {
      method: "POST",
      body: `email=${encodeURIComponent(email)}&name=&agree=on`,
      headers: { "content-type": "application/x-www-form-urlencoded" },
    }),
  );
  const header = r.headers.get("set-cookie");
  if (header) ctx.cookies.set(REQUEST_COOKIE, header.split(";")[0].slice(REQUEST_COOKIE.length + 1));
  return r.headers.get("location");
}

async function approverMove(id: string, action: string): Promise<number> {
  const { POST } = await import("@/app/api/admin/requests/[id]/route");
  const r = await POST(
    new Request(`https://lazy.example/api/admin/requests/${id}`, {
      method: "POST",
      body: JSON.stringify({ action }),
      headers: { "content-type": "application/json", "x-approver-secret": SECRET },
    }),
    { params: Promise.resolve({ id }) },
  );
  return r.status;
}

// Lane 72094: "/" shows the request where /join did (/join only redirects there now). Its page as
// text, or `→ <path>` where it redirects.
async function joinPage(search: Record<string, string> = {}): Promise<string> {
  const { default: Root } = await import("@/app/page");
  try {
    return renderToStaticMarkup(await Root({ searchParams: Promise.resolve(search) }))
      .replace(/<script[\s\S]*?<\/script>/g, "")
      .replace(/<[^>]+>/g, " ")
      .replace(/&#x27;/g, "'")
      .replace(/\s+/g, " ");
  } catch (e) {
    const digest = String((e as { digest?: unknown })?.digest);
    if (!digest.startsWith("NEXT_REDIRECT")) throw e;
    return `→ ${digest.split(";")[2]}`;
  }
}

describe("lane 71775: the 403 after the approver's approval", () => {
  it("says Spotify has not let the account in yet, keeps Connect, and offers the form; a second request replaces the cookie", async () => {
    expect(await ask("typo@example.test")).toBe("/join");
    const { listRequests } = await import("@/lib/app-db");
    const [req] = await listRequests("pending");
    for (const a of ["rem_ok", "allowlisted", "approve"]) expect(await approverMove(req.id, a), a).toBe(200);

    // Spotify refuses the account signing in: back to "/", nothing claimed (lane 72094; /join before).
    const { signInDecision } = await import("@/lib/auth");
    expect(await signInDecision({ id: SPOTIFY_NOT_REGISTERED })).toBe("/?from=spotify");
    const t = await joinPage({ from: "spotify" });
    expect(t).toContain(MISMATCH);
    expect(t.indexOf(MISMATCH)).toBeLessThan(t.indexOf("Connect Spotify"));
    expect(t).toContain("If you typed a different e-mail than your Spotify account uses, send the right one below.");
    expect(t).toContain("Send request");
    const { requestState } = await import("@/lib/app-db");
    expect(await requestState(req.id)).toEqual({ state: "approved", email: "typo@example.test" });

    // Without the 403, the approved screen has no form: it starts the sign-in.
    expect(await joinPage()).not.toContain("Send request");

    // Review of 4937c2da: resending the SAME address from that form keeps this browser's approved
    // request. A decoy cookie there stranded it on "Request sent" with its claim refused.
    const before = ctx.cookies.get(REQUEST_COOKIE);
    expect(await ask("typo@example.test")).toBe("/join");
    expect(ctx.cookies.get(REQUEST_COOKIE)).toBe(before);
    expect(await joinPage()).not.toContain("Request sent for app access!");

    // The second request, with the right address, is the browser's request now.
    expect(await ask("right@example.test")).toBe("/join");
    const after = await joinPage();
    expect(after).toContain("Request sent for app access!");
    // The waiting screen names no address: a decoy (71724 F3) has none.
    expect(after).not.toContain("right@example.test");
    expect(after).not.toContain("typo@example.test");

    // A browser whose cookie names another address still gets the decoy for an address with an open
    // request: the cookie is kept only for the browser's own address (71724 F3 holds).
    const mine = ctx.cookies.get(REQUEST_COOKIE);
    expect(await ask("typo@example.test")).toBe("/join");
    expect(ctx.cookies.get(REQUEST_COOKIE)).not.toBe(mine);
    const { isDecoyRequestCookie } = await import("@/lib/request-cookie");
    expect(isDecoyRequestCookie(ctx.cookies.get(REQUEST_COOKIE)!)).toBe(true);

    // Review of 3fff16ee: with a cookie, a duplicate address and a new one cost the same request
    // reads, so the answer's timing does not tell a stranger which addresses have asked.
    const count = async (email: string) => {
      const n0 = reads.n;
      await ask(email);
      return reads.n - n0;
    };
    const decoy = ctx.cookies.get(REQUEST_COOKIE)!;
    const dup = await count("typo@example.test");
    ctx.cookies.set(REQUEST_COOKIE, decoy);
    const fresh = await count("fresh@example.test");
    expect(dup).toBe(fresh);
  });

  it("a request still waiting for the approver keeps the waiting line, not the mismatch", async () => {
    expect(await ask("wait@example.test")).toBe("/join");
    const { listRequests } = await import("@/lib/app-db");
    const [req] = await listRequests("pending");
    expect(await approverMove(req.id, "rem_ok")).toBe(200);
    expect(await joinPage({ from: "spotify" })).toBe("→ /");
    const t = await joinPage();
    expect(t).toContain("Request sent for app access!");
    expect(t).not.toContain(MISMATCH);
    expect(t).not.toContain("Send request");
  });
});
