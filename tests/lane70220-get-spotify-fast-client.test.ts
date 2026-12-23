// Lane 70220, finding 70177-6 (test from lane 70177's hand mutants): getSpotify (src/lib/session.ts) builds the FAST client for the
// signed-in user's actions and pages (`spotifyClient(uid, accessToken, false, source)`).
// client.ts's RATE_LIMIT_RETRIES ({ fast: 3, patient: 12 }): an interactive call gives
// up after a few short 429s, while the patient client (background scans) rides out 12. Nothing
// held the `false`: tests/lane8054-get-spotify-store-blip.test.ts stubs spotifyClient and reads
// only the token, so `true` passed it, and a Play or Add to queue would then sit through up to
// 12 rate-limit waits before answering.
//
// Real chain: session.ts, auth.ts's readSpotifyAccessToken, the token core. Stubbed: the Phase 1
// token store, redirect, and spotifyClient (records its arguments). Pattern of lane8054.
import { describe, expect, it, vi } from "vitest";

const OWNER = "aaaaaaaaaaaa";
process.env.OWNER_UID = OWNER;

const seen = vi.hoisted(() => ({ args: [] as unknown[][] }));
vi.mock("next/navigation", () => ({
  redirect: (to: string) => {
    throw new Error(`REDIRECT ${to}`);
  },
}));
// Lane 71710: production's token store (token-store-app.ts); main stubbed Phase 1's owner store.
vi.mock("@/lib/token-store-app", () => ({
  appTokenStore: () => ({
    async get(uid: string) {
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
  spotifyClient: (...args: unknown[]) => {
    seen.args.push(args);
    return {};
  },
}));

const { getSpotify } = await import("@/lib/session");
const { mintUid } = await import("@/lib/identity");

describe("getSpotify's client", () => {
  it("is the fast (not patient) client, tagged with the caller's source", async () => {
    await getSpotify(mintUid(OWNER), "action:playTrack");
    expect(seen.args).toHaveLength(1);
    const [uid, token, patient, source] = seen.args[0];
    expect(uid).toBe(OWNER);
    expect(token).toMatchObject({ accessToken: "tok" });
    expect(patient).toBe(false);
    expect(source).toBe("action:playTrack");
  });
});
