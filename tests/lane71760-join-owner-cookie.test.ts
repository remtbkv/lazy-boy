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
import { copy, html as escaped } from "./copy-text";

vi.mock("@/app/(app)/actions", () => ({ login: async () => {} }));
vi.mock("next/headers", async () => (await import("./isolation/authz-context")).nextHeadersMock());
vi.mock("next/server", async (orig) => (await import("./isolation/authz-context")).nextServerMock(await orig()));
// "/"'s waiting screen polls through the app router, which a static render does not mount.
vi.mock("next/navigation", async (orig) => ({ ...(await orig<typeof import("next/navigation")>()), useRouter: () => ({ refresh() {} }) }));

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

// Lane 72094: "/" shows the cookie's request where /join did (/join only redirects there now). Its
// page as text, or `→ <path>` where it redirects.
const page = async () => {
  try {
    return renderToStaticMarkup(await (await import("@/app/page")).default({ searchParams: Promise.resolve({}) }));
  } catch (e) {
    const digest = String((e as { digest?: unknown })?.digest);
    if (!digest.startsWith("NEXT_REDIRECT")) throw e;
    return `→ ${digest.split(";")[2]}`;
  }
};

async function cookieFor(state: "pending" | "approved" | "claimed"): Promise<string> {
  const r = await createJoinRequest({ email: `${state}@example.com`, name: "", agreed: true, now: NOW });
  if (!r.ok) throw new Error(r.reason);
  if (state !== "pending") await seedApprovedInvite(db.raw(), { rid: r.id, uid: "xxxxxxxxxxxx", invitedAt: NOW - 1000 });
  if (state === "claimed") await db.raw().execute({ sql: "UPDATE requests SET status = 'claimed' WHERE id = :r", args: { r: r.id } });
  return signRequestCookie(r.id, NOW);
}

describe("71724 F4: / under SIGNUPS=owner with a request cookie (lane 72094: / holds what /join showed)", () => {
  it("shows nothing about the request, in each request state: on to /home as for any browser", async () => {
    const seen: Record<string, string> = { pending: escaped(copy("T10")), approved: escaped(copy("T24")), claimed: "→ /login" };
    for (const state of ["pending", "approved", "claimed"] as const) {
      await db.raw().execute("DELETE FROM requests");
      await db.raw().execute("DELETE FROM users WHERE is_admin = 0");
      vi.stubEnv("SIGNUPS", "invite");
      ctx.cookies.set(REQUEST_COOKIE, await cookieFor(state));
      expect(await page(), `${state} under invite`).toContain(seen[state]);
      vi.stubEnv("SIGNUPS", "owner");
      expect(await page(), `${state} under owner`).toBe("→ /home");
    }
  });

  it("sends the app database nothing for the cookie under owner", async () => {
    ctx.cookies.set(REQUEST_COOKIE, signRequestCookie("abcdefghijkl", NOW));
    await expectShutJoinReadsNothing(page);
  });
});
