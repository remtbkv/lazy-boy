// Finding 7758-1 (lane 7758's test, landed by lane 7782). /api/now-playing promises "a 503
// when it can't tell" (the route's header) and says a 200 {playing:null} on a failure "made
// Home finish() the current song and mint a provisional play mid-song" (its catch). A
// signed-in request whose Spotify token read fails (a store blip) got exactly that 200 null:
// spotifyAccessTokenFor swallows the error (auth.ts `.catch(() => null)`) and the route read
// "no token" as "nothing playing". The signed-out and idle 200 nulls are pinned in
// now-playing-route.test.ts.
//
// Real chain: the route, require-user, session-gate, auth.ts's spotifyAccessTokenFor and the
// token core. Stubbed: auth() (a signed-in session for the owner), the Phase 1 token store
// (its read rejects, or answers the owner's row), the Spotify client, the user store, the mode.
import { beforeEach, describe, expect, it, vi } from "vitest";

const OWNER = "aaaaaaaaaaaa";
process.env.OWNER_UID = OWNER;

const state = vi.hoisted(() => ({
  tokenRead: "ok" as "ok" | "fail" | "none",
  spotifyCalls: 0,
}));

vi.mock("@/lib/auth", async (orig) => {
  const real = await orig<typeof import("@/lib/auth")>();
  return { ...real, auth: async () => ({ user: {}, uid: "aaaaaaaaaaaa", admin: true, expires: "2099-01-01" }) };
});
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
  SpotifyError: class SpotifyError extends Error {
    constructor(
      public status: number,
      message: string,
    ) {
      super(message);
    }
  },
  spotifyCooldownMs: () => 0,
  spotifyClient: () => ({
    currentlyPlaying: async () => {
      state.spotifyCalls++;
      return { track: { id: "t1", name: "Song" }, isPlaying: true, progressMs: 60_000, durationMs: 200_000, context: null };
    },
    contextName: async () => null,
  }),
}));
vi.mock("@/lib/db", async (orig) => ({
  ...(await orig<typeof import("@/lib/db")>()),
  forUser: () => ({ getContextName: async () => undefined, recordContexts: async () => {} }),
}));
vi.mock("@/lib/budget/mode", () => ({ currentMode: async () => "normal" }));

const { GET } = await import("@/app/api/now-playing/route");
const { clearNowPlayingMemo } = await import("@/lib/now-playing-memo");
// Production's per-user 5 s answer memo (Phase 4a) would replay one case's answer to the next.
beforeEach(() => clearNowPlayingMemo());

beforeEach(() => {
  state.tokenRead = "ok";
  state.spotifyCalls = 0;
});

describe("/api/now-playing when the signed-in user's token read fails (7758-1)", () => {
  it("control: a token read that answers serves the playing track", async () => {
    const res = await GET();
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.playing?.track?.id).toBe("t1");
    expect(body.u).toBe(OWNER);
  });

  it("a failed token read is 'could not tell' (non-200), never 200 {playing:null}", async () => {
    state.tokenRead = "fail";
    const res = await GET();
    const body = await res.json();
    expect(state.spotifyCalls).toBe(0);
    expect({ status: res.status, playing: body.playing }).not.toEqual({ status: 200, playing: null });
    expect(res.status).toBe(503);
  });

  // Lane 7793. An allowed session whose row reads as nothing (cleared between the gate and the
  // route, e.g. a sign-out in another tab) is the same "could not tell" as a thrown read: the
  // route cannot tell the two apart, and a missing row on the next request is refused at the gate.
  it("a token read that answers nothing past the gate is also 503, never 200 {playing:null}", async () => {
    state.tokenRead = "none";
    const res = await GET();
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: "unavailable" });
    expect(state.spotifyCalls).toBe(0);
  });

  // Lane 7793. The failure is this request's only: the next poll whose read succeeds serves the
  // track, so nothing memoizes the rejected read across requests.
  it("a 503 on a failed read, then the next good read serves the playing track", async () => {
    state.tokenRead = "fail";
    expect((await GET()).status).toBe(503);
    state.tokenRead = "ok";
    const res = await GET();
    expect(res.status).toBe(200);
    expect((await res.json()).playing?.track?.id).toBe("t1");
    expect(state.spotifyCalls).toBe(1);
  });
});
