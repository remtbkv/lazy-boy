// Lane 71229 kill test: only invalid_grant is terminal.
// token-core.ts:38-41 "Only terminal failures should log the user out; a transient one must not."
// and :116 "A revoked/invalid refresh token is the one case that truly needs re-login." with
// `if (res.status === 400 && data?.error === "invalid_grant")`. No test sends a 400 with any other
// error, so `if (res.status === 400)` passes the 127 files that reach token-core: a 400
// invalid_client (a rotated or mistyped client secret) would then delete the owner's token row,
// and a fixed secret could not bring the grant back without a new sign-in.
// Real token core, a memory store, scripted token endpoint. No store, no Spotify.
// Landed by lane 71269 for finding 71229-3 (kills mutant C7, any 400 terminal).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTokenCore, RefreshError } from "@/lib/token-core";
import { A, EXPIRED, memoryTokenStore } from "./isolation/harness";

beforeEach(() => {
  process.env.SPOTIFY_CLIENT_ID = "cid";
  process.env.SPOTIFY_CLIENT_SECRET = "csecret";
});
afterEach(() => {
  vi.unstubAllGlobals();
});

describe("71229: a 400 that is not invalid_grant keeps the grant", () => {
  it("invalid_client: getValidAccessToken rejects with a transient RefreshError and the row stays", async () => {
    let calls = 0;
    vi.stubGlobal("fetch", async () => {
      calls++;
      return Response.json({ error: "invalid_client", error_description: "Invalid client secret" }, { status: 400 });
    });
    const mem = memoryTokenStore({ [A]: { accessToken: "at", refreshToken: "rt-live", expiresAt: EXPIRED } });
    const got = await createTokenCore(mem.store).getValidAccessToken(A).then(
      (v) => ({ value: v }),
      (e: unknown) => ({ error: e }),
    );
    const err = "error" in got ? got.error : null;
    console.log(`[71229 400] calls=${calls} got=${JSON.stringify(got)} terminal=${err instanceof RefreshError ? err.terminal : "n/a"} row=${JSON.stringify(mem.rows.get(A) ?? null)}`);
    expect(err).toBeInstanceOf(RefreshError);
    expect((err as RefreshError).terminal).toBe(false);
    expect(mem.rows.get(A)?.refreshToken).toBe("rt-live");
  });
});
