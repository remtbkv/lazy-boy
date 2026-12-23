// Lane 71791, lane 71786's finding F6 (the port line's copy of 8024-5). getSpotify()
// (src/lib/session.ts) redirects to /reconnect whenever spotifyAccessTokenFor answers undefined, and
// spotifyAccessTokenFor turned a FAILED token read into undefined (auth.ts `.catch(() => null)`).
// session.ts says the redirect is for "no token (the row is gone)". A store blip on the token read
// therefore sent a signed-in user to /reconnect ("Spotify needs you to sign in again ... Lazy Boy has
// stopped recording your listening"), which is false. converge/final carries the fix (afa65a94,
// lane 8074); this is the same change on the port line, with lane 8054's test adapted to Phase 2's
// token store.
//
// Real chain: session.ts, auth.ts's spotifyAccessTokenFor and the token core. Stubbed: the app
// database's token store (its read rejects, answers null, or answers a row), next/navigation's
// redirect (throws a marker), the Spotify layer.
import { beforeEach, describe, expect, it, vi } from "vitest";

// A friend's uid, not OWNER_UID: the admin's first read would run the token move's copy first.
const UID = "cccccccccccc";

const state = vi.hoisted(() => ({ tokenRead: "ok" as "ok" | "fail" | "none" }));

vi.mock("next/navigation", () => ({
  redirect: (to: string) => {
    throw new Error(`REDIRECT ${to}`);
  },
}));
vi.mock("@/lib/token-store-app", () => ({
  appTokenStore: () => ({
    async get(uid: string) {
      if (state.tokenRead === "fail") throw new Error("store unavailable (stub)");
      if (state.tokenRead === "none") return null;
      return { uid, accessToken: "tok", refreshToken: "r", expiresAt: Math.floor(Date.now() / 1000) + 3600, rev: "b" };
    },
    async set() {},
    async update() {
      return true;
    },
    async clear() {},
    async remove() {},
    async lock() {
      return "l";
    },
    async unlock() {},
  }),
}));
vi.mock("@/lib/spotify", () => ({
  spotifyClient: (uid: string, token: unknown) => ({ uid, token }),
}));

const { getSpotify } = await import("@/lib/session");
const { mintUid } = await import("@/lib/identity");
const uid = mintUid(UID);

beforeEach(() => {
  state.tokenRead = "ok";
});

describe("getSpotify on a token read failure (lane 71786 F6, 8024-5 on the port line)", () => {
  it("control: a stored token builds the client", async () => {
    const sp = (await getSpotify(uid, "test")) as unknown as { token: { accessToken: string } };
    expect(sp.token.accessToken).toBe("tok");
  });

  it("control: no token row redirects to /reconnect (session.ts's stated case)", async () => {
    state.tokenRead = "none";
    await expect(getSpotify(uid, "test")).rejects.toThrow("REDIRECT /reconnect");
  });

  it("a store blip on the token read is an error to retry, not a redirect to /reconnect", async () => {
    state.tokenRead = "fail";
    const out = await getSpotify(uid, "test").then(
      () => "resolved",
      (e: Error) => e.message,
    );
    console.log(`[F6] token read failed -> getSpotify: ${out}`);
    expect(out).not.toMatch(/^REDIRECT/);
    expect(out).toBe("Couldn't read your Spotify session. Try again in a moment.");
  });
});
