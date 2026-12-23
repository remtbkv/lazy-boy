// Lane 70220, finding 70177-5 (test from lane 70177's hand mutants): requireUser's three wrappers (src/lib/require-user.ts) for a missing
// and an unreachable user, beyond the route's status and marker that
// tests/isolation/process-state.test.ts holds. require-user.ts:7-9: "unavailable ... never a
// redirect and never a 401 ... a route answers 503, a page throws a retryable error, an action
// answers { ok: false, retry: true }". clean-progress.tsx holds its polls for the 503's
// Retry-After; history-actions.ts turns `retry` into RetryableAuthError.
//
// Real chain: require-user.ts and session-gate.ts. Stubbed: auth() (the session), redirect.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { A } from "./isolation/harness";

const state = vi.hoisted(() => ({ session: null as null | Record<string, unknown> }));
vi.mock("@/lib/auth", () => ({ auth: async () => state.session }));
vi.mock("next/navigation", () => ({
  redirect: (to: string) => {
    throw new Error(`REDIRECT ${to}`);
  },
}));
// Lane 72094: a refused page reads the request cookie (a browser waiting to be let in goes to "/");
// this browser holds none.
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => undefined }) }));

const { requirePageUser, requireRouteUser, requireActionUser, RetryableAuthError } = await import(
  "@/lib/require-user"
);

const unavailable = { user: {}, expires: "", idUnavailable: true };
beforeEach(() => {
  state.session = null;
});

describe("unavailable (the identity check could not run)", () => {
  it("a route answers 503 with Retry-After 5", async () => {
    state.session = unavailable;
    const r = (await requireRouteUser()) as Response;
    expect(r.status).toBe(503);
    expect(r.headers.get("retry-after")).toBe("5");
  });
  it("a page throws the retryable error, never a redirect", async () => {
    state.session = unavailable;
    await expect(requirePageUser()).rejects.toBeInstanceOf(RetryableAuthError);
  });
  it("an action answers ok:false with retry:true", async () => {
    state.session = unavailable;
    expect(await requireActionUser()).toEqual({
      ok: false,
      error: "Couldn't confirm your session just now. Try again in a moment.",
      retry: true,
    });
  });
});

describe("refused (no session)", () => {
  it("a page redirects to /login; an action answers Not authenticated without retry", async () => {
    await expect(requirePageUser()).rejects.toThrow("REDIRECT /login");
    expect(await requireActionUser()).toEqual({ ok: false, error: "Not authenticated" });
  });
  it("allowed: each wrapper answers the gate", async () => {
    state.session = { user: {}, expires: "", uid: A, admin: true };
    expect(await requirePageUser()).toEqual({ uid: A, admin: true });
    expect(await requireActionUser()).toEqual({ uid: A, admin: true });
  });
});
