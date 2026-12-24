// Lane 72722 (Rem's call Q18 A, Dec 23, 2026; queue 70277-3): an expired sign-in whose renewal
// is still stored tries one more renewal before acting signed out. After two refreshes raced, the
// loser's invalid_grant left a row the clear kept (its refresh token had moved on) whose access
// token was already expired, and getValidAccessToken answered null ("log out and back in", a
// skipped sync) though one refresh with the row's own refresh token would have worked. It now
// refreshes once more with that token, as tokenForTick does; a second dead grant answers null.
// Real token core over the isolation harness's memory store; the token endpoint is scripted.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTokenCore } from "@/lib/token-core";
import { A, EXPIRED, memoryTokenStore } from "./isolation/harness";

beforeEach(() => {
  process.env.SPOTIFY_CLIENT_ID = "cid";
  process.env.SPOTIFY_CLIENT_SECRET = "csecret";
});
afterEach(() => vi.unstubAllGlobals());

const sentToken = (init?: RequestInit) => new URLSearchParams(String(init?.body ?? "")).get("refresh_token") ?? "";

describe("72722 Q18: a kept rotated row at EXPIRED gets one more renewal", () => {
  it("the row's own refresh token is tried once, and its grant is the answer", async () => {
    const mem = memoryTokenStore({ [A]: { accessToken: "at-old", refreshToken: "rt-old", expiresAt: EXPIRED } });
    const core = createTokenCore(mem.store);
    const sent: string[] = [];
    vi.stubGlobal("fetch", async (_u: unknown, init?: RequestInit) => {
      const rt = sentToken(init);
      sent.push(rt);
      if (rt === "rt-old") {
        // The race's winner rotated the refresh token, and its access token has expired since.
        await mem.store.set(A, { accessToken: "at-rotated", refreshToken: "rt-rotated", expiresAt: EXPIRED });
        return Response.json({ error: "invalid_grant" }, { status: 400 });
      }
      return Response.json({ access_token: "at-renewed", expires_in: 3600, refresh_token: "rt-renewed" });
    });
    const got = await core.getValidAccessToken(A);
    expect(sent).toEqual(["rt-old", "rt-rotated"]);
    expect(got?.accessToken).toBe("at-renewed");
    expect(mem.rows.get(A)?.accessToken).toBe("at-renewed");
  });

  it("the second renewal's dead grant answers null, with no third call", async () => {
    const mem = memoryTokenStore({ [A]: { accessToken: "at-old", refreshToken: "rt-old", expiresAt: EXPIRED } });
    const core = createTokenCore(mem.store);
    const sent: string[] = [];
    vi.stubGlobal("fetch", async (_u: unknown, init?: RequestInit) => {
      const rt = sentToken(init);
      sent.push(rt);
      if (rt === "rt-old") await mem.store.set(A, { accessToken: "at-rotated", refreshToken: "rt-rotated", expiresAt: EXPIRED });
      if (rt === "rt-rotated") await mem.store.set(A, { accessToken: "at-r2", refreshToken: "rt-r2", expiresAt: EXPIRED });
      return Response.json({ error: "invalid_grant" }, { status: 400 });
    });
    expect(await core.getValidAccessToken(A)).toBeNull();
    expect(sent).toEqual(["rt-old", "rt-rotated"]);
  });
});
