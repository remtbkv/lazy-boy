// Lane 71775: Spotify's 403 at the first sign-in of a request the approver approved. The approval
// comes only after the typed address is on Spotify's User Management list, so /v1/me's 403 then
// means the account signing in uses another address: /join says "The e-mail you typed doesn't
// match your Spotify account" and offers the request form again, and a second request with the
// right address replaces the browser's request cookie. The 403 returns before the claim
// (lane 71732's signInDecision), so the invite stays unclaimed.
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/app/(app)/actions", () => ({ login: async () => {} }));
vi.mock("next/headers", async () => (await import("./authz-context")).nextHeadersMock());
vi.mock("next/server", async (orig) => (await import("./authz-context")).nextServerMock(await orig()));

import { ctx, resetContext } from "./authz-context";
import { useUserFiles } from "./user-dbs";
import { REQUEST_COOKIE } from "@/lib/request-cookie";
import { SPOTIFY_NOT_REGISTERED } from "@/lib/spotify/userinfo";

vi.setConfig({ testTimeout: 120_000 });

const SECRET = "approver-test-secret-0123456789abcdef";
const MISMATCH = "The e-mail you typed doesn't match your Spotify account.";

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

async function joinPage(error?: string): Promise<string> {
  const { default: JoinPage } = await import("@/app/(auth)/join/page");
  const el = await JoinPage({ searchParams: Promise.resolve(error ? { error } : {}) });
  return renderToStaticMarkup(el)
    .replace(/<[^>]+>/g, " ")
    .replace(/&#x27;/g, "'")
    .replace(/\s+/g, " ");
}

describe("lane 71775: the 403 after the approver's approval", () => {
  it("says the typed e-mail doesn't match, keeps Connect, and offers the form; a second request replaces the cookie", async () => {
    expect(await ask("typo@example.test")).toBe("/join");
    const { listRequests } = await import("@/lib/app-db");
    const [req] = await listRequests("pending");
    for (const a of ["rem_ok", "allowlisted", "approve"]) expect(await approverMove(req.id, a), a).toBe(200);

    // Spotify refuses the account signing in: back to /join, nothing claimed.
    const { signInDecision } = await import("@/lib/auth");
    expect(await signInDecision({ id: SPOTIFY_NOT_REGISTERED })).toBe("/join?error=spotify");
    const t = await joinPage("spotify");
    expect(t).toContain(MISMATCH);
    expect(t.indexOf(MISMATCH)).toBeLessThan(t.indexOf("Connect Spotify"));
    expect(t).toContain("typo@example.test");
    expect(t).toContain("Ask again with the e-mail your Spotify account uses");
    expect(t).toContain("Ask to join");
    const { requestState } = await import("@/lib/app-db");
    expect(await requestState(req.id)).toEqual({ state: "approved", email: "typo@example.test" });

    // Without the 403, the approved screen has no form.
    expect(await joinPage()).not.toContain("Ask to join");

    // The second request, with the right address, is the browser's request now.
    expect(await ask("right@example.test")).toBe("/join");
    const after = await joinPage();
    expect(after).toContain("You're on the list.");
    // Land's waiting screen names no address: a decoy (71724 F3) has none (join/page.tsx).
    expect(after).not.toContain("right@example.test");
    expect(after).not.toContain("typo@example.test");
  });

  it("a request still waiting for the approver keeps the waiting line, not the mismatch", async () => {
    expect(await ask("wait@example.test")).toBe("/join");
    const { listRequests } = await import("@/lib/app-db");
    const [req] = await listRequests("pending");
    expect(await approverMove(req.id, "rem_ok")).toBe(200);
    const t = await joinPage("spotify");
    expect(t).toContain("Rem hasn't let you in yet.");
    expect(t).not.toContain(MISMATCH);
    expect(t).not.toContain("Ask to join");
  });
});
