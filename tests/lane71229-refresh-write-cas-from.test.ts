// Lane 71229 kill test: the refresh's write is a compare-and-set on the refresh token it
// refreshed FROM, the store's, not the one the caller started with.
// - token-core.ts:168-170 "The refresh's write: a compare-and-set on the refresh token it
//   refreshed from, like clearTokensIfStale."
// - token-core.ts:264-265 "Last resort: refresh ourselves rather than fail the request — with the
//   STORE's current refresh token, not the one this caller started with, which the winner may
//   have rotated."
// The suite's memory store (tests/isolation/harness.ts) ignores set()'s third argument, so no
// test sees which token the write compares on: `setRefreshedTokens(uid, updated, triedToken)` at
// :250 or :269 passes the 127 files that reach token-core. Under either, Spotify rotates the
// row's refresh token while the write lands nowhere: the row keeps the now-used token and the
// next refresh's invalid_grant signs the user out.
// A memory store here makes set()'s compare as db.ts's setSpotifyTokens does. Scripted token
// endpoint; no store, no Spotify.
// Closes finding 71229-1 (mutants C5 at :250, C6 at :269); landed by lane 71267.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SpotifyTokens } from "@/lib/db";
import { createTokenCore, type TokenStore } from "@/lib/token-core";
import { A, EXPIRED } from "./isolation/harness";

function casStore(row: SpotifyTokens | null, lockFree: boolean) {
  const s = { row };
  const store: TokenStore = {
    async get() {
      return s.row ? { ...s.row } : null;
    },
    async set(_uid, t, fromRefreshToken) {
      if (fromRefreshToken === null && s.row) return;
      if (typeof fromRefreshToken === "string" && s.row?.refreshToken !== fromRefreshToken) return;
      s.row = { accessToken: t.accessToken, refreshToken: t.refreshToken, expiresAt: t.expiresAt };
    },
    async clear() {
      s.row = null;
    },
    async lock() {
      return lockFree ? "l" : null; // not free: a holder that stalled past every wait
    },
    async unlock() {},
  };
  return { s, store };
}

let sent: string[] = [];
beforeEach(() => {
  process.env.SPOTIFY_CLIENT_ID = "cid";
  process.env.SPOTIFY_CLIENT_SECRET = "csecret";
  sent = [];
  vi.stubGlobal("fetch", async (_input: RequestInfo | URL, init?: RequestInit) => {
    sent.push(new URLSearchParams(String(init?.body ?? "")).get("refresh_token") ?? "");
    return Response.json({ access_token: "at-new", refresh_token: "rt-rotated", expires_in: 3600 });
  });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("71229: the refresh writes over the refresh token it sent", () => {
  it("lock holder: the caller started from rt-old, the store holds rt-row; the rotated grant lands", async () => {
    const { s, store } = casStore({ accessToken: "at-row", refreshToken: "rt-row", expiresAt: EXPIRED }, true);
    const got = await createTokenCore(store).refreshShared(A, "rt-old");
    console.log(`[71229 cas lock] sent=${JSON.stringify(sent)} got=${got.accessToken} row=${JSON.stringify(s.row)}`);
    expect(sent).toEqual(["rt-row"]);
    expect(s.row?.refreshToken).toBe("rt-rotated");
  });

  it("last resort after both waits: the same, with the lease never freed", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "Date"] });
    const { s, store } = casStore({ accessToken: "at-row", refreshToken: "rt-row", expiresAt: EXPIRED }, false);
    const p = createTokenCore(store).refreshShared(A, "rt-old");
    await vi.advanceTimersByTimeAsync(40_000);
    const got = await p;
    console.log(`[71229 cas last] sent=${JSON.stringify(sent)} got=${got.accessToken} row=${JSON.stringify(s.row)}`);
    expect(sent).toEqual(["rt-row"]);
    expect(s.row?.refreshToken).toBe("rt-rotated");
  });
});
