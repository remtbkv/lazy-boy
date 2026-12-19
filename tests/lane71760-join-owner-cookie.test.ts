// Lane 71760, finding 71724 F4: under SIGNUPS=owner, /join shows the closed notice and no form to
// every visitor, a request cookie's holder included (PHASE4A.md §2 item 1), and reads nothing from
// the app database for that cookie. Under invite the cookie's state shows as before.
// Harness: tests/isolation/join-routes.test.ts's.
import { randomBytes } from "node:crypto";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createJoinRequest } from "@/lib/app-db";
import { REQUEST_COOKIE, signRequestCookie } from "@/lib/request-cookie";
import { appTokenStore } from "@/lib/token-store-app";
import { ctx, resetContext } from "./isolation/authz-context";
import { expectShutJoinReadsNothing, freshAppDb, seedApprovedInvite, seedUser } from "./isolation/harness";

vi.mock("@/app/(app)/actions", () => ({ login: async () => {} }));
vi.mock("next/headers", async () => (await import("./isolation/authz-context")).nextHeadersMock());

const NOW = Date.now();
let db: ReturnType<typeof freshAppDb>;

beforeEach(async () => {
  db = freshAppDb();
  resetContext();
  vi.stubEnv("TOKEN_KEYS", `v1:${randomBytes(32).toString("base64")}`);
  vi.stubEnv("SIGNUPS", "invite");
  vi.stubEnv("AUTH_SECRET", "lane71760-auth-secret-0123456789abcdef");
  vi.spyOn(console, "error").mockImplementation(() => {});
  await appTokenStore().get("aaaaaaaaaaaa" as never);
  await seedUser(db.raw(), { uid: "aaaaaaaaaaaa", status: "active", admin: true });
});
afterEach(() => {
  db.close();
  resetContext();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const page = async () =>
  renderToStaticMarkup(await (await import("@/app/(auth)/join/page")).default({ searchParams: Promise.resolve({}) }));

async function cookieFor(state: "pending" | "approved" | "claimed"): Promise<string> {
  const r = await createJoinRequest({ email: `${state}@example.com`, name: "", agreed: true, now: NOW });
  if (!r.ok) throw new Error(r.reason);
  if (state !== "pending") await seedApprovedInvite(db.raw(), { rid: r.id, uid: "xxxxxxxxxxxx", invitedAt: NOW - 1000 });
  if (state === "claimed") await db.raw().execute({ sql: "UPDATE requests SET status = 'claimed' WHERE id = :r", args: { r: r.id } });
  return signRequestCookie(r.id, NOW);
}

describe("71724 F4: /join under SIGNUPS=owner with a request cookie", () => {
  it("shows the closed notice and nothing about the request, in each request state", async () => {
    const seen: Record<string, string> = { pending: "Your request is in", approved: "Connect Spotify", claimed: "Your account is connected" };
    for (const state of ["pending", "approved", "claimed"] as const) {
      await db.raw().execute("DELETE FROM requests");
      await db.raw().execute("DELETE FROM users WHERE is_admin = 0");
      vi.stubEnv("SIGNUPS", "invite");
      ctx.cookies.set(REQUEST_COOKIE, await cookieFor(state));
      expect(await page(), `${state} under invite`).toContain(seen[state]);
      vi.stubEnv("SIGNUPS", "owner");
      const html = await page();
      expect(html, `${state} under owner`).not.toContain(seen[state]);
      expect(html, `${state} under owner`).toContain("isn&#x27;t taking requests right now");
      expect(html, `${state} under owner`).not.toContain("<form");
    }
  });

  it("sends the app database nothing for the cookie under owner", async () => {
    ctx.cookies.set(REQUEST_COOKIE, signRequestCookie("abcdefghijkl", NOW));
    await expectShutJoinReadsNothing(async () => (await import("@/app/(auth)/join/page")).default({ searchParams: Promise.resolve({}) }));
  });
});
