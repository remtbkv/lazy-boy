// Lane 71791, lane 71786's finding F7, through the real Auth.js OAuth callback (authz harness,
// oauthCallback).
//
// The jwt callback's sign-in branch answered null when the row it re-reads (signedInUser) had stopped
// being active since signIn admitted it (the tick marked the old grant dead, a deletion started, or
// SIGNUPS flipped), and Auth.js then clears the cookies and goes on to the redirect to /home
// (@auth/core lib/actions/callback/index.js), which lands on /login with no message: the person
// finished Spotify's consent and is back where they started. It now throws, so the person lands on
// /login with an error code and its line.
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const stub = vi.hoisted(() => ({ flipSecond: false, findCalls: 0 }));

vi.mock("next/headers", async () => (await import("./authz-context")).nextHeadersMock());
vi.mock("next/server", async (orig) => (await import("./authz-context")).nextServerMock(await orig()));
vi.mock("@/lib/app-db", async (orig) => {
  const real = (await orig()) as typeof import("@/lib/app-db");
  return {
    ...real,
    findUserByAccountId: async (aid: string) => {
      stub.findCalls++;
      const row = await real.findUserByAccountId(aid);
      // The second read is the jwt callback's (signedInUser): the row moved off `active` in between.
      if (stub.flipSecond && stub.findCalls === 2 && row) return { ...row, status: "needs_reconnect" as const };
      return row;
    },
  };
});

import { loginErrorMessage } from "@/lib/login-error";
import { become, installSpotify, seedRem } from "./authz-harness";
import { oauthCallback } from "./authz-registry";

vi.setConfig({ hookTimeout: 60_000, testTimeout: 60_000 });

beforeAll(() => installSpotify());
beforeEach(async () => {
  stub.flipSecond = false;
  stub.findCalls = 0;
  await seedRem();
  await become("anon");
});

const landing = (res: Response) => new URL(res.headers.get("location") ?? "", "http://127.0.0.1:3000");
const setsSession = (res: Response) =>
  res.headers.getSetCookie().some((c) => /^authjs\.session-token=[^;]+/.test(c) && !/Max-Age=0|Expires=Thu, 01 Jan 1970/i.test(c));

describe("the row moving off active between signIn and jwt (lane 71786 F7)", () => {
  it("control: Rem's sign-in completes to /home with a session cookie", async () => {
    const res = await oauthCallback("REM");
    expect(landing(res).pathname).toBe("/home");
    expect(setsSession(res)).toBe(true);
  });

  it("lands on /login with an error code and its line, not on /login by way of /home with no message", async () => {
    stub.flipSecond = true;
    const res = await oauthCallback("REM");
    const at = landing(res);
    const code = at.searchParams.get("error");
    console.log(`[F7] row moved -> ${at.pathname}${at.search} (find calls ${stub.findCalls}): ${loginErrorMessage(code ?? undefined)}`);
    expect(stub.findCalls).toBe(2);
    expect(at.pathname).toBe("/login");
    expect(code).toBeTruthy();
    expect(loginErrorMessage(code ?? undefined)).toBeTruthy();
    expect(setsSession(res)).toBe(false);
  });
});
