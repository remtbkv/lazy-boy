// Lane 70699 (hand mutants over session-gate.ts and require-user.ts since 0fc236c1): the gate's
// verdict for the session states no test held.
//
// 1. An identity check that could not run outranks a dead grant. require-user.ts:8-10:
//    "unavailable (the identity check could not run): never a redirect and never a 401, so the
//    browser keeps its stores". A cookie can carry `error` (auth.ts:301 sets it, and a route that
//    rewrites the cookie keeps it) while the next request's identity check is unavailable; the
//    session callback then hands requireUser both `idUnavailable` and `error` (auth.ts:345-346).
//    session-gate.ts:46 answers that "unavailable" before :48 can mark a dead grant.
// 2. A page's gate carries the session's admin flag as it is: /usage (usage/page.tsx:251
//    `if (!user.admin) notFound();`) is the one reader, through requirePageUser.
//
// Real chain: session-gate.ts, require-user.ts. Stubbed: auth() (the session), redirect.
import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ session: null as null | Record<string, unknown> }));
vi.mock("@/lib/auth", () => ({ auth: async () => state.session }));
vi.mock("next/navigation", () => ({
  redirect: (to: string) => {
    throw new Error(`REDIRECT ${to}`);
  },
}));

const { gateFromSession } = await import("@/lib/session-gate");
const { requirePageUser, requireRouteUser, requireActionUser, RetryableAuthError } = await import(
  "@/lib/require-user"
);

const UID = "aaaaaaaaaaaa";
const blipWithDeadGrant = { user: {}, expires: "", idUnavailable: true, error: "RefreshAccessTokenError" };

beforeEach(() => {
  state.session = null;
});

describe("an unavailable identity check with a dead-grant cookie stays unavailable", () => {
  it("the gate answers unavailable, not a refusal", () => {
    expect(gateFromSession(blipWithDeadGrant as never)).toEqual({ kind: "unavailable" });
  });

  it("a page throws the retryable error, a route answers 503 without the signed-out marker, an action retries", async () => {
    state.session = blipWithDeadGrant;
    await expect(requirePageUser()).rejects.toBeInstanceOf(RetryableAuthError);
    const r = (await requireRouteUser()) as Response;
    expect(r.status).toBe(503);
    expect(r.headers.get("x-lb-signed-out")).toBeNull();
    expect(await requireActionUser()).toMatchObject({ ok: false, retry: true });
  });
});

describe("a page's gate keeps the session's admin flag", () => {
  it("a non-admin session gets admin: false from requirePageUser", async () => {
    state.session = { user: {}, expires: "", uid: UID, admin: false };
    expect(await requirePageUser()).toEqual({ uid: UID, admin: false });
  });
});
