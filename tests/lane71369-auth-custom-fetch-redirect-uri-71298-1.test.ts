// Lane 71369 kill test for finding 71298-1: the Spotify provider's customFetch pins the token
// exchange's redirect_uri to the loopback CALLBACK_URL. src/lib/auth.ts:179-180 "Force the same
// loopback redirect_uri in the token exchange (Auth.js would otherwise send the normalized
// `localhost` one, which Spotify rejects)", :186 `body.set("redirect_uri", CALLBACK_URL);` and
// :189 `return fetch(input, init);` (line numbers at 73d5cfe1). The authz harness sends every
// request from 127.0.0.1 with AUTH_URL deleted, so there the rewrite is a no-op and dropping :186
// passed the full suite; here the body carries a `localhost` redirect_uri, so dropping :186 leaves
// it unchanged and returning anything but fetch's answer at :189 loses the stub's Response.
// Real: auth.ts's customFetch and CALLBACK_URL (auth.ts:31-34, AUTH_URL unset). Stubbed:
// next-auth's default export (records the config, as lane71229's test does), the Spotify
// provider (records its options), the Phase 1 token store and global fetch.
import { describe, expect, it, vi } from "vitest";

const st = vi.hoisted(() => {
  delete process.env.AUTH_URL;
  return {
    opts: null as null | Record<symbol, (input: RequestInfo | URL, init?: RequestInit) => Promise<unknown>>,
    calls: [] as { input: RequestInfo | URL; init?: RequestInit }[],
  };
});
vi.mock("next-auth", () => ({
  default: () => ({ handlers: {}, signIn: async () => {}, signOut: async () => {}, auth: async () => null }),
  customFetch: Symbol("customFetch"),
}));
vi.mock("next-auth/providers/spotify", () => ({
  default: (opts: typeof st.opts) => {
    st.opts = opts;
    return { id: "spotify", type: "oauth", options: opts };
  },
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
const sentinel = new Response("token-stub", { status: 200 });
vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
  st.calls.push({ input, init });
  return sentinel;
});

const { customFetch } = await import("next-auth");
await import("@/lib/auth");

describe("71298-1: the token exchange forwards the loopback redirect_uri", () => {
  it("rewrites a localhost redirect_uri to 127.0.0.1 and returns fetch's Response", async () => {
    const cf = st.opts![customFetch as symbol];
    const body = new URLSearchParams({
      grant_type: "authorization_code",
      code: "c",
      redirect_uri: "http://localhost:3000/api/auth/callback/spotify",
    });
    const got = await cf("https://accounts.spotify.com/api/token", { method: "POST", body });
    expect(st.calls).toHaveLength(1);
    const sent = st.calls[0].init?.body as URLSearchParams;
    console.log(`[71298-1 customFetch] redirect_uri=${sent.get("redirect_uri")} sentinel=${got === sentinel}`);
    expect(st.calls[0].input).toBe("https://accounts.spotify.com/api/token");
    expect(sent.get("redirect_uri")).toBe("http://127.0.0.1:3000/api/auth/callback/spotify");
    expect(sent.get("code")).toBe("c");
    expect(got).toBe(sentinel);
  });
});
