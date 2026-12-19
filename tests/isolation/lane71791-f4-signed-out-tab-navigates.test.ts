// Lane 71791, lane 71786's finding F4: a tab whose session or grant ended kept running as if signed in.
// The app's signed-out 401 cleared this browser's stores (user-storage.ts clearIfSignedOut) and nothing
// else: no client code navigated, so the chip read as nothing playing, the day list stopped moving
// and the first button pressed toasted "Not authenticated"; for a dead grant nothing said capture had
// stopped until the person navigated or reloaded, while the 50-play limit on what can be recovered
// ran. A dead grant also got the same 401 as a real sign-out, so the client could not tell the two
// apart.
//
// After the fix: the 401 carries `x-lb-reconnect: 1` when the grant is what died (requireRouteUser),
// and clearIfSignedOut sends the tab to /reconnect for that and to /login otherwise, except in the
// window after this tab's own Log out or Disconnect submit (markLeaving), whose redirect is on its
// way. The tab's heartbeat is SyncOnLoad's POST /api/sync (every 2 minutes and on focus).
//
// Part one through the real Auth.js (authz harness): friend A under SIGNUPS=invite with a dead grant,
// and no session. Part two: clearIfSignedOut with a stand-in `location`.
import { createClient } from "@libsql/client";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("next/headers", async () => (await import("./authz-context")).nextHeadersMock());
vi.mock("next/server", async (orig) => (await import("./authz-context")).nextServerMock(await orig()));

import { appDatabaseUrl } from "@/lib/app-db";
import { mintUid } from "@/lib/identity";
import { appTokenStore } from "@/lib/token-store-app";
import * as storage from "@/lib/user-storage";
import { become, installSpotify, seedRem } from "./authz-harness";

vi.setConfig({ hookTimeout: 60_000, testTimeout: 60_000 });

const A = "aaaaaaaaaaaa";

beforeAll(() => installSpotify());
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  installSpotify();
});

async function deadGrantFriend(): Promise<void> {
  await seedRem();
  vi.stubEnv("SIGNUPS", "invite");
  await appTokenStore().set(mintUid(A), { accessToken: "at-A-friend", refreshToken: "rt-A-friend", expiresAt: Math.floor(Date.now() / 1000) - 10 });
  const c = createClient({ url: appDatabaseUrl(), intMode: "number" });
  await c.execute({ sql: "UPDATE users SET status = 'needs_reconnect', status_at = ? WHERE uid = ?", args: [Date.now(), A] });
  c.close();
  const spotify = globalThis.fetch;
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const body = init?.body instanceof URLSearchParams ? init.body : new URLSearchParams(typeof init?.body === "string" ? init.body : "");
    if (url.startsWith("https://accounts.spotify.com/api/token") && body.get("refresh_token") === "rt-A-friend") {
      return Response.json({ error: "invalid_grant" }, { status: 400 });
    }
    return spotify(input, init);
  });
  await become("friendA");
}

describe("the signed-out 401 says when the grant is what died (lane 71786 F4)", () => {
  it("a dead grant's 401 carries the reconnect marker beside the signed-out one", async () => {
    await deadGrantFriend();
    const { requireRouteUser } = await import("@/lib/require-user");
    const r = await requireRouteUser();
    expect(r).toBeInstanceOf(Response);
    const res = r as Response;
    console.log(`[F4] dead grant 401: ${res.status} signed-out=${res.headers.get("x-lb-signed-out")} reconnect=${res.headers.get("x-lb-reconnect")}`);
    expect(res.status).toBe(401);
    expect(storage.isSignedOutResponse(res)).toBe(true);
    expect(res.headers.get("x-lb-reconnect")).toBe("1");
  });

  it("control: no session's 401 carries the signed-out marker alone", async () => {
    await seedRem();
    await become("anon");
    const { requireRouteUser } = await import("@/lib/require-user");
    const res = (await requireRouteUser()) as Response;
    expect(res.status).toBe(401);
    expect(storage.isSignedOutResponse(res)).toBe(true);
    expect(res.headers.get("x-lb-reconnect")).toBeNull();
  });
});

describe("a tab that gets the signed-out 401 leaves for sign-in (lane 71786 F4)", () => {
  const res = (status: number, headers: Record<string, string>) => ({ status, headers: new Headers(headers) });
  const tab = () => {
    const assign = vi.fn();
    vi.stubGlobal("location", { assign, pathname: "/home" });
    return assign;
  };

  it("to /login for a session that ended, to /reconnect for a dead grant", () => {
    const assign = tab();
    storage.clearIfSignedOut(res(401, { "x-lb-signed-out": "1" }), A);
    storage.clearIfSignedOut(res(401, { "x-lb-signed-out": "1", "x-lb-reconnect": "1" }), A);
    console.log(`[F4] tab navigations: ${JSON.stringify(assign.mock.calls)}`);
    expect(assign.mock.calls).toEqual([["/login"], ["/reconnect"]]);
  });

  it("control: a 503, a 500 or a plain 401 neither clears nor navigates", () => {
    const assign = tab();
    storage.clearIfSignedOut(res(503, {}), A);
    storage.clearIfSignedOut(res(500, {}), A);
    storage.clearIfSignedOut(res(401, {}), A);
    expect(assign).not.toHaveBeenCalled();
  });

  // Last: the window is module state for the rest of the file.
  it("not in the window after this tab's own Log out or Disconnect submit, whose redirect is on its way", () => {
    const assign = tab();
    storage.markLeaving();
    storage.clearIfSignedOut(res(401, { "x-lb-signed-out": "1" }), A);
    expect(assign).not.toHaveBeenCalled();
  });
});
