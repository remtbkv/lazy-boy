// Lane 71791, lane 71786's finding F2: Log out pressed while the Spotify grant is dead ended nothing.
// The session gate refuses a session whose grant is gone (`deadGrant`, session-gate.ts), and
// logOutFrom acted only on `allowed`, on the reasoning that a refused session "has nothing left to
// end". A dead grant is not that: the identity verdict is allowed (needs_reconnect is a signed-in
// status), the epoch has not moved, and the token row is kept for the tick's confirmation. So the
// action bumped no epoch, deleted no token row, cleared this browser's cookie and showed /signed-out
// ("logged out of Lazy Boy on every browser ... Your history so far is kept"), while the other
// browsers stayed signed in and the kept row let the confirmation answer `revoked`, which deletes the
// account on day 4.
//
// Through the real Auth.js and the real logout action (authz harness): friend A under
// SIGNUPS=invite, A's token stale and its refresh answered invalid_grant, so A's session is the
// dead-grant one. After the fix Log out runs for A's own row as it does for a live session.
import { createClient } from "@libsql/client";
import { logoutForm } from "../page-user";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("next/headers", async () => (await import("./authz-context")).nextHeadersMock());
vi.mock("next/server", async (orig) => (await import("./authz-context")).nextServerMock(await orig()));

import { appDatabaseUrl } from "@/lib/app-db";
import { mintUid } from "@/lib/identity";
import { appTokenStore } from "@/lib/token-store-app";
import { become, installSpotify, run, seedRem } from "./authz-harness";

vi.setConfig({ hookTimeout: 60_000, testTimeout: 60_000 });

const A = "aaaaaaaaaaaa";
const app = () => createClient({ url: appDatabaseUrl(), intMode: "number" });
async function rowOf(uid: string) {
  const c = app();
  const u = (await c.execute({ sql: "SELECT status, session_epoch FROM users WHERE uid = ?", args: [uid] })).rows[0];
  const n = (await c.execute({ sql: "SELECT count(*) AS n FROM user_tokens WHERE uid = ?", args: [uid] })).rows[0].n;
  c.close();
  return { status: String(u.status), epoch: Number(u.session_epoch), tokenRows: Number(n) };
}

beforeAll(() => installSpotify());
beforeEach(async () => {
  await seedRem();
  vi.stubEnv("SIGNUPS", "invite");
  // A's grant died at Spotify: the stored token is stale and its refresh answers invalid_grant.
  await appTokenStore().set(mintUid(A), {
    accessToken: "at-A-friend",
    refreshToken: "rt-A-friend",
    expiresAt: Math.floor(Date.now() / 1000) - 10,
  });
  // The first request that met the dead refresh stopped A and kept the row (markGrantDead); the
  // token core remembers that refresh token as dead for the process, so set the row as it left it.
  const c = app();
  await c.execute({ sql: "UPDATE users SET status = 'needs_reconnect', status_at = ? WHERE uid = ?", args: [Date.now(), A] });
  c.close();
  const spotify = globalThis.fetch;
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const body = init?.body instanceof URLSearchParams ? init.body : new URLSearchParams(typeof init?.body === "string" ? init.body : "");
    if (url.startsWith("https://accounts.spotify.com/api/token") && body.get("refresh_token") === "rt-A-friend") {
      return Response.json({ error: "invalid_grant", error_description: "Refresh token revoked" }, { status: 400 });
    }
    return spotify(input, init);
  });
  await become("friendA");
});
afterEach(() => {
  vi.unstubAllEnvs();
  installSpotify();
});

describe("Log out with a dead grant (lane 71786 F2)", () => {
  it("control: A's session is the dead-grant refusal, A's row needs_reconnect with its token row kept", async () => {
    const { requireUser } = await import("@/lib/require-user");
    expect(await requireUser()).toMatchObject({ kind: "refused", deadGrant: true });
    // Land 71758: the dead refresh this request met discarded A's token row (token-core deadGrant, after the
    // failure's own verdict, lane 71808); the port line kept it for the tick's confirmation.
    expect(await rowOf(A)).toEqual({ status: "needs_reconnect", epoch: 0, tokenRows: 0 });
  });

  it("ends A's sessions and drops A's token row, as /signed-out then says", async () => {
    const before = await rowOf(A);
    const out = await run(async () => (await import("@/app/(app)/actions")).logout(logoutForm(A)));
    const after = await rowOf(A);
    console.log(`[F2] logout with a dead grant: ${JSON.stringify(out)} before ${JSON.stringify(before)} after ${JSON.stringify(after)}`);
    expect(out).toMatchObject({ kind: "redirect" });
    expect(after.epoch).toBe(before.epoch + 1);
    expect(after.tokenRows).toBe(0);
    // Log out deletes nothing else: A's row stays, and Rem's session and token are untouched. Land 71758 (Rem, Dec 19,
    // 4:40 AM): the dead grant's verdict is written at Log out, before the token row goes; A's grant is young, so
    // revoked (deleted on day 4, tests/isolation/lane71758-logout-dead-grant-verdict.test.ts).
    expect(after.status).toBe("revoked");
    expect(await rowOf(process.env.OWNER_UID as string)).toEqual({ status: "active", epoch: 0, tokenRows: 1 });
  });
});
