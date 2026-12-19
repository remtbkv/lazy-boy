// Lane 71791, lane 71786's finding F1, through the real Auth.js OAuth callback (authz harness,
// oauthCallback).
//
// auth.ts's signIn callback awaited resolveSignIn with no catch, and Auth.js turns anything a signIn
// callback throws into AccessDenied (@auth/core lib/actions/callback/index.js, handleAuthorized), the
// code /login explains as "This Spotify account has no place on Lazy Boy yet". So a store error
// during sign-in told Rem, or a connected friend, that they had no place. A failed statement is not a
// refusal: the callback now lands on /login?error=Unavailable, whose line says to try again
// (login-error.ts's generic line until Rem words one), and the retry signs in.
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const stub = vi.hoisted(() => ({
  find: "real" as "real" | "throw",
  findCalls: 0,
  recordThrows: 0,
}));

vi.mock("next/headers", async () => (await import("./authz-context")).nextHeadersMock());
vi.mock("next/server", async (orig) => (await import("./authz-context")).nextServerMock(await orig()));
vi.mock("@/lib/app-db", async (orig) => {
  const real = (await orig()) as typeof import("@/lib/app-db");
  return {
    ...real,
    findUserByAccountId: async (aid: string) => {
      stub.findCalls++;
      if (stub.find === "throw") throw new Error("app database unavailable (stub)");
      return real.findUserByAccountId(aid);
    },
    recordSignIn: async (...a: Parameters<typeof real.recordSignIn>) => {
      if (stub.recordThrows > 0) {
        stub.recordThrows--;
        throw new Error("app database unavailable (stub)");
      }
      return real.recordSignIn(...a);
    },
  };
});

import { loginErrorMessage } from "@/lib/login-error";
import { become, installSpotify, seedRem } from "./authz-harness";
import { oauthCallback } from "./authz-registry";

vi.setConfig({ hookTimeout: 60_000, testTimeout: 60_000 });

beforeAll(() => installSpotify());
beforeEach(async () => {
  stub.find = "real";
  stub.findCalls = 0;
  stub.recordThrows = 0;
  await seedRem();
  await become("anon");
});

const landing = (res: Response) => new URL(res.headers.get("location") ?? "", "http://127.0.0.1:3000");

describe("a store error during Rem's sign-in (lane 71786 F1)", () => {
  it("control: Rem's sign-in completes to /home", async () => {
    const at = landing(await oauthCallback("REM"));
    expect(at.pathname).toBe("/home");
    expect(at.searchParams.get("error")).toBeNull();
  });

  it("the account lookup failing lands on /login?error=Unavailable, never AccessDenied's no-place line", async () => {
    stub.find = "throw";
    const at = landing(await oauthCallback("REM"));
    const code = at.searchParams.get("error");
    console.log(`[F1] lookup threw -> ${at.pathname}?error=${code}: ${loginErrorMessage(code ?? undefined)}`);
    expect(code).not.toBe("AccessDenied");
    expect(at.pathname).toBe("/login");
    expect(code).toBe("Unavailable");
    expect(loginErrorMessage(code ?? undefined)).not.toMatch(/no place/);
  });

  it("recordSignIn failing after the row was found lands on Unavailable too, and the retry signs in", async () => {
    stub.recordThrows = 1;
    const first = landing(await oauthCallback("REM"));
    console.log(`[F1] recordSignIn threw -> ${first.pathname}?error=${first.searchParams.get("error")}`);
    expect(first.searchParams.get("error")).toBe("Unavailable");
    await become("anon");
    const retry = landing(await oauthCallback("REM"));
    expect(retry.pathname).toBe("/home");
    expect(retry.searchParams.get("error")).toBeNull();
  });
});
