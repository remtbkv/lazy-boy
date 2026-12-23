// Lane 8024, finding 8024-5. getSpotify() (src/lib/session.ts:13-16) redirects to /login whenever
// spotifyAccessTokenFor answers undefined, and spotifyAccessTokenFor turns a FAILED token read into
// undefined (auth.ts:122 `.catch(() => null)`). session.ts:2 says the redirect is for "no token (the
// row is gone)". A store blip on the token read therefore sends a signed-in user to /login, which
// bounces them to /home (login/page.tsx:14, the session carries no error), from whatever action or
// playlist page they were on. 7758-1 fixed the same swallow for /api/now-playing only.
//
// Real chain: session.ts, auth.ts's spotifyAccessTokenFor and the token core. Stubbed: the Phase 1
// token store (its read rejects, answers null, or answers the owner's row), next/navigation's
// redirect (throws a marker), the Spotify layer. Pattern of lane7782-now-playing-token-read-failure.
import { beforeEach, describe, expect, it, vi } from "vitest";

const OWNER = "aaaaaaaaaaaa";
process.env.OWNER_UID = OWNER;

const state = vi.hoisted(() => ({ tokenRead: "ok" as "ok" | "fail" | "none" }));

vi.mock("next/navigation", () => ({
  redirect: (to: string) => {
    throw new Error(`REDIRECT ${to}`);
  },
}));
// Lane 71710: production's token store (token-store-app.ts); main stubbed Phase 1's owner store.
vi.mock("@/lib/token-store-app", () => ({
  appTokenStore: () => ({
    async get(uid: string) {
      if (state.tokenRead === "fail") throw new Error("store unavailable (stub)");
      if (state.tokenRead === "none") return null;
      return { uid, accessToken: "tok", refreshToken: "r", expiresAt: Math.floor(Date.now() / 1000) + 3600 };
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
const uid = mintUid(OWNER);

beforeEach(() => {
  state.tokenRead = "ok";
});

describe("getSpotify on a token read failure (8024-5)", () => {
  it("control: a stored token builds the client", async () => {
    const sp = (await getSpotify(uid, "test")) as unknown as { token: { accessToken: string } };
    expect(sp.token.accessToken).toBe("tok");
  });

  it("control: no token row redirects to /reconnect (session.ts's stated case, production's decision 20; /login on main)", async () => {
    state.tokenRead = "none";
    await expect(getSpotify(uid, "test")).rejects.toThrow("REDIRECT /reconnect");
  });

  it("a store blip on the token read is not answered with a redirect to /reconnect or /login", async () => {
    state.tokenRead = "fail";
    const out = await getSpotify(uid, "test").then(
      () => "resolved",
      (e: Error) => e.message,
    );
    console.log(`[8024-5] token read failed -> getSpotify: ${out}`);
    expect(out).not.toBe("REDIRECT /login");
    expect(out).not.toBe("REDIRECT /reconnect");
  });
});
