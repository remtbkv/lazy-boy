// Lane 8588, finding 70119-1 (red test from lane 70119). startCleanAction and deletePlaylistAction
// checked the token with spotifyAccessTokenFor, which turns a FAILED token read into undefined, and
// answered undefined with `throw new Error("Not authenticated")`, which fail() hands the user as the
// toast. The user passed requireActionUser a line earlier, so a store blip told a signed-in user they
// were not authenticated, while Merge in the same moment (getSpotify, session.ts, 8024-5) said
// "Couldn't read your Spotify session. Try again in a moment." Both actions now give getSpotify's
// sentence on a failed read; no token row still answers "Not authenticated". Lane 71613 (finding
// 70528-1) deleted deletePlaylistAction, which had no caller, and its two cases here with it.
//
// Real chain: actions.ts, auth.ts's readSpotifyAccessToken, session.ts, the token core. Stubbed: the
// Phase 1 token store (its read rejects, answers null, or answers the owner's row), the gate
// (allowed), next/navigation, next/server, next/cache, and fetch (any call fails the test; none should
// run on these paths). Pattern of lane8054-get-spotify-store-blip.
import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ tokenRead: "ok" as "ok" | "fail" | "none" }));

vi.mock("next/server", () => ({ after: () => {} }));
vi.mock("next/navigation", () => ({
  unstable_rethrow: () => {},
  redirect: (to: string) => {
    throw new Error(`REDIRECT ${to}`);
  },
}));
vi.mock("next/cache", () => ({ revalidatePath: () => {}, unstable_cache: (f: unknown) => f }));
vi.mock("@/lib/require-user", async () => {
  const { ownerUid } = await import("./owner-store");
  return {
    requireActionUser: async () => ({ uid: ownerUid(), admin: true }),
    requireRouteUser: async () => ({ uid: ownerUid(), admin: true }),
  };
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

const fetches: string[] = [];
vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
  fetches.push(String(input));
  throw new Error("no network in this test");
});

const { startCleanAction, mergeAction } = await import("@/app/(app)/actions");

const errorOf = (r: { ok: boolean }) => (r as { error?: string }).error;

beforeEach(() => {
  state.tokenRead = "fail";
  fetches.length = 0;
});

describe("a failed token read inside Clean and Delete (70119-1)", () => {
  it("control: mergeAction (via getSpotify) names the failed read", async () => {
    const r = await mergeAction(process.env.OWNER_UID as string, ["p1", "p2"]);
    console.log(`[8588] mergeAction on a failed token read -> ${JSON.stringify(r)}`);
    expect(r.ok).toBe(false);
    expect(errorOf(r)).toBe("Couldn't read your Spotify session. Try again in a moment.");
    expect(fetches).toEqual([]);
  });

  for (const [name, run] of [["startCleanAction", () => startCleanAction(process.env.OWNER_UID as string, "p1")]] as const) {
    it(`${name} gives getSpotify's sentence on a failed token read, not "Not authenticated"`, async () => {
      const merge = await mergeAction(process.env.OWNER_UID as string, ["p1", "p2"]);
      const r = await run();
      console.log(`[8588] ${name} on a failed token read -> ${JSON.stringify(r)}`);
      expect(r.ok).toBe(false);
      expect(errorOf(r)).toBe(errorOf(merge));
      expect(fetches).toEqual([]);
    });

    it(`control: ${name} with no token row still answers "Not authenticated"`, async () => {
      state.tokenRead = "none";
      const r = await run();
      console.log(`[8588] ${name} with no token row -> ${JSON.stringify(r)}`);
      expect(r).toEqual({ ok: false, error: "Not authenticated" });
      expect(fetches).toEqual([]);
    });
  }
});
