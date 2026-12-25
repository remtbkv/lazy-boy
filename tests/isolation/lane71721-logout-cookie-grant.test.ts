// Lane 71721, QUEUE 70461-3 on converge/final: Log out stops capture on the user_tokens path (RULINGS Oct 15,
// 1:33 PM: "signs the person out of every browser and stops recording").
//
// 70461-3 was local main's hole: Log out deleted the token row, but a cookie that still carried a Spotify grant
// put it back at its next request (the no-row migration wrote insert-if-absent), so capture resumed. On this line
// tokens never ride in the cookie and Log out ends every session (session_epoch + 1) and deletes the user_tokens
// row in one batch. This file presents exactly that cookie after the real Log out, at the old epoch and at the
// new one, through the real Auth.js and the routes, then runs the cron; and checks the admin's one-time
// plaintext copy (token-move.ts) does not bring his token back either.
import { beforeAll, describe, expect, it, vi } from "vitest";
import { logoutForm, pagePost } from "../page-user";

vi.mock("next/headers", async () => (await import("./authz-context")).nextHeadersMock());
vi.mock("next/server", async (orig) => (await import("./authz-context")).nextServerMock(await orig()));

import { FAR, OWNER_UID, SECRETS, become, installSpotify, request, run, seedRem, sessionCookie, spotifyCalls, tokenRow } from "./authz-harness";
import { ctx, flushAfter } from "./authz-context";

const COOKIE = "authjs.session-token";
const GRANT = { accessToken: "at-COOKIE", refreshToken: "rt-COOKIE", expiresAt: FAR };

beforeAll(() => installSpotify());

async function logOutRem(): Promise<void> {
  await seedRem();
  await become("rem");
  expect(JSON.parse((await tokenRow())!).app, "Rem's token row before Log out").not.toBeNull();
  const out = await run(async () => (await import("@/app/(app)/actions")).logout(logoutForm()));
  expect(out).toMatchObject({ kind: "redirect" });
  await flushAfter();
  expect(await tokenRow(), "a token row left after Log out").toBeNull();
}

async function replay(cookie: string): Promise<void> {
  const { NextRequest } = await import("next/server");
  const { GET: authGet } = await import("@/app/api/auth/[...nextauth]/route");
  const { GET: libraryGet } = await import("@/app/api/search/library/route");
  const { POST: syncPost } = await import("@/app/api/sync/route");
  for (const call of [
    () => authGet(new NextRequest(request("/api/auth/session"))),
    () => libraryGet(request("/api/search/library")),
    () => syncPost(pagePost()),
  ]) {
    await become("anon");
    ctx.cookies.set(COOKIE, cookie);
    await run(call);
    await flushAfter();
  }
}

describe("70461-3: Log out stops capture on the user_tokens path", () => {
  it("a cookie carrying a Spotify grant, at the old epoch or the new one, puts no token row back, and the cron records nothing", async () => {
    await logOutRem();
    spotifyCalls.length = 0;
    await replay(await sessionCookie("rem", SECRETS.auth, { ep: 0, ...GRANT }));
    expect(await tokenRow(), "the old-epoch cookie's grant written back").toBeNull();
    // The new epoch: what a cookie minted after Log out carries. It still finds no row, and its grant is not
    // a source of one.
    await replay(await sessionCookie("rem", SECRETS.auth, { ep: 1, ...GRANT }));
    expect(await tokenRow(), "the current-epoch cookie's grant written back").toBeNull();
    expect(spotifyCalls.filter((c) => c.bearer === "at-COOKIE" || c.refreshToken === "rt-COOKIE"), "the cookie's grant reached Spotify").toEqual([]);

    await become("anon");
    const { GET } = await import("@/app/api/cron/sync/route");
    const res = await GET(request("/api/cron/sync", { headers: { authorization: `Bearer ${SECRETS.cron}` } }));
    await flushAfter();
    expect(res.status, "the cron after Log out").toBe(503);
    expect(spotifyCalls.filter((c) => /recently-played|currently-playing/.test(c.url)), "a capture call after Log out").toEqual([]);
    expect(await tokenRow()).toBeNull();
  });

  it("the admin's plaintext token copy runs once ever: a fresh process's first read after Log out copies nothing back", async () => {
    await logOutRem();
    // As if Log out's clear of the plaintext row had failed, or a revert had written it back.
    const { forUser } = await import("@/lib/db");
    const { mintUid } = await import("@/lib/identity");
    const uid = mintUid(OWNER_UID as string);
    await forUser(uid).setSpotifyTokens({ accessToken: "at-PLAIN", refreshToken: "rt-PLAIN", expiresAt: FAR });
    const { withAdminTokenMove } = await import("@/lib/token-move");
    const { appTokenStore } = await import("@/lib/token-store-app");
    const { createTokenCore } = await import("@/lib/token-core");
    const store = withAdminTokenMove(appTokenStore(), () => OWNER_UID as string);
    expect(await store.get(uid), "the first read in a fresh process").toBeNull();
    expect(await createTokenCore(store).tokenForTick(uid), "the tick's token").toBeNull();
    expect(JSON.parse((await tokenRow())!).app, "user_tokens after the read").toBeNull();
  });
});
