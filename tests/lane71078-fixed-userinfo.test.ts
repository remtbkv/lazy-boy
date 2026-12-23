// Lane 71078, finding 71078-1 (property P-U3, seeds 71078 / 20261217 / 424242, every case red
// before lane 71114's fix).
// CLAUDE.md:96: userinfo.ts is "sign-in's raw /v1/me read; any non-OK answer (the dev-mode 403
// among them) becomes the spotify-not-registered profile". userinfo.ts:35 at 1d826c2a
// (`const body = await res.text();`) read the body before it looked at the status, so a non-OK
// answer whose body read fails rejected instead; lane 71114 fixed it with `.catch(() => "")`, the
// read still coming first. Shrunk case: status
// 403 (the dev-mode refusal; P-U3's shrink to the lowest status gives 300, same result), a body
// stream that errors before its first byte, access token "at". Landed by lane 71114 with the fix.
import { afterEach, describe, expect, it, vi } from "vitest";
import { SPOTIFY_NOT_REGISTERED, SPOTIFY_UNAVAILABLE, spotifyUserinfo } from "@/lib/spotify/userinfo";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const brokenBody = () =>
  new ReadableStream<Uint8Array>({
    start(ctrl) {
      ctrl.error(new TypeError("terminated (stub: connection reset mid-body)"));
    },
  });

describe("71078-1: a non-OK /v1/me answer whose body cannot be read", () => {
  // Production answers a 403 (the dev-mode refusal) not-registered and any other non-OK unavailable
  // (userinfo.ts); main answered not-registered to both. Either way the unreadable body never throws.
  for (const [status, id] of [[403, SPOTIFY_NOT_REGISTERED], [300, SPOTIFY_UNAVAILABLE]] as const) {
    it(`status ${status}: resolves the ${id} profile, no throw`, async () => {
      vi.spyOn(console, "warn").mockImplementation(() => {});
      vi.stubGlobal("fetch", async () => new Response(brokenBody(), { status }));
      const p = await spotifyUserinfo({ tokens: { access_token: "at" } });
      expect(p.id).toBe(id);
    });
  }
});

// Lane 71218, finding 71153-3: mutant 6a (userinfo.ts:35 `.catch(() => "")` to `.catch(() => "{}")`)
// passed the whole suite. A 200 whose body read fails must reject at :40 (`JSON.parse("")` throws),
// never resolve a profile with no id.
describe("71153-3: a 200 /v1/me answer whose body cannot be read", () => {
  it("status 200: rejects, no profile", async () => {
    vi.stubGlobal("fetch", async () => new Response(brokenBody(), { status: 200 }));
    await expect(spotifyUserinfo({ tokens: { access_token: "at" } })).rejects.toThrow(SyntaxError);
  });
});
