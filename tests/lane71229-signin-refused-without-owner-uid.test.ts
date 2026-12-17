// Lane 71229 kill test: the signIn callback refuses every sign-in while OWNER_UID is unset.
// src/lib/auth.ts:194-196 "With no OWNER_UID configured there is no uid to put on the cookie, so
// every sign-in is refused (multi-user Phase 1)." and docs/SECURITY.md "every sign-in is refused
// while `OWNER_UID` is unset. A refused login gets AccessDenied before the token is written."
// owner.ts's isOwnerSignIn refuses an unset OWNER_UID only while SPOTIFY_OWNER_ID is unset too;
// with SPOTIFY_OWNER_ID set (production and .env.local set it) the owner's own profile passes
// it, so auth.ts:199-202 is the only refusal: dropping it lets the callback answer true.
// Real: auth.ts's signIn callback, owner.ts, identity.ts. Stubbed: next-auth's default export
// (records the config, as lane70268's test does) and the Phase 1 token store.
// Finding 71229-6 (QUEUE.md), landed by lane 71270.
import { afterEach, describe, expect, it, vi } from "vitest";

const st = vi.hoisted(() => ({
  cfg: null as null | { callbacks: Record<string, (...a: unknown[]) => Promise<unknown>> },
}));
vi.mock("next-auth", () => ({
  default: (cfg: typeof st.cfg) => {
    st.cfg = cfg;
    return { handlers: {}, signIn: async () => {}, signOut: async () => {}, auth: async () => null };
  },
  customFetch: Symbol("customFetch"),
}));
vi.mock("@/lib/token-store-owner", () => ({
  ownerTokenStore: () => ({
    async get() { return null; },
    async set() {},
    async clear() {},
    async lock() { return "l"; },
    async unlock() {},
  }),
}));
vi.stubGlobal("fetch", async () => {
  throw new Error("no network in this test");
});

await import("@/lib/auth");
const signIn = st.cfg!.callbacks.signIn as (p: { profile?: { id?: string } }) => Promise<unknown>;
const saved = { owner: process.env.OWNER_UID, spotify: process.env.SPOTIFY_OWNER_ID };

afterEach(() => {
  process.env.OWNER_UID = saved.owner;
  if (saved.spotify === undefined) delete process.env.SPOTIFY_OWNER_ID;
  else process.env.SPOTIFY_OWNER_ID = saved.spotify;
  vi.restoreAllMocks();
});

describe("71229: no OWNER_UID, no sign-in", () => {
  it("control: with OWNER_UID set, the SPOTIFY_OWNER_ID profile signs in", async () => {
    process.env.SPOTIFY_OWNER_ID = "spotify-owner";
    expect(await signIn({ profile: { id: "spotify-owner" } })).toBe(true);
  });

  it("OWNER_UID unset, SPOTIFY_OWNER_ID set: the owner's own profile is refused", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    delete process.env.OWNER_UID;
    process.env.SPOTIFY_OWNER_ID = "spotify-owner";
    const got = await signIn({ profile: { id: "spotify-owner" } });
    console.log(`[71229 owner-uid] signIn=${JSON.stringify(got)}`);
    expect(got).toBe(false);
  });
});
