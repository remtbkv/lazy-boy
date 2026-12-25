// Lane 71805, audit 71804 F6: Merge, Subtract's preview, Save diff, Save to Liked and Remove from
// playlist called Spotify with no per-user window, so one stuck tab or a replayed request could open
// the app-wide rate limit for every user's probe. They now share one window (LIBRARY_WRITE_LIMIT,
// ten a minute per user per instance); past it the action answers busy before any Spotify call.
// Merge and Subtract also refuse more than 50 picked playlists. Harness: the F3 test's mocks (one
// owner, a scripted fetch that counts calls).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("next/server", () => ({ after: () => {} }));
vi.mock("next/cache", () => ({ revalidatePath: () => {} }));
vi.mock("next/navigation", () => ({ unstable_rethrow: () => {}, redirect: () => {} }));
vi.mock("@/lib/auth", () => ({}));
vi.mock("@/lib/require-user", async () => {
  const { ownerUid } = await import("./owner-store");
  return { requireActionUser: async () => ({ uid: ownerUid(), admin: true }) };
});
vi.mock("@/lib/session", async () => {
  const { spotifyClient } = await import("@/lib/spotify");
  const { ownerUid } = await import("./owner-store");
  return {
    getSpotify: async () => spotifyClient(ownerUid(), { uid: ownerUid(), accessToken: "test-token" }, false, "sim"),
  };
});

const actions = await import("@/app/(app)/actions");
const { clearUserBuckets } = await import("@/lib/user-bucket");

let calls = 0;
beforeEach(() => {
  clearUserBuckets();
  calls = 0;
  vi.stubGlobal("fetch", async () => {
    calls++;
    return new Response(null, { status: 200 });
  });
});
afterEach(() => vi.unstubAllGlobals());

const BUSY = { ok: false, error: "Too many library changes in a minute. Wait a moment and try again." };

describe("lane 71805 (71804 F6): the library actions share one per-user window", () => {
  it("the eleventh Save to Liked in a minute answers busy and makes no Spotify call", async () => {
    for (let i = 0; i < 10; i++) expect(await actions.saveToLikedAction(process.env.OWNER_UID as string, `t${i}`)).toEqual({ ok: true });
    expect(calls).toBe(10);
    expect(await actions.saveToLikedAction(process.env.OWNER_UID as string, "t10")).toEqual(BUSY);
    expect(calls).toBe(10);
  });

  it("the window is shared: ten likes leave no room for a merge, a save diff, a subtract or a remove", async () => {
    for (let i = 0; i < 10; i++) await actions.saveToLikedAction(process.env.OWNER_UID as string, `t${i}`);
    const before = calls;
    expect(await actions.mergeAction(process.env.OWNER_UID as string, ["a", "b"])).toEqual(BUSY);
    expect(await actions.saveCompareDiffAction(process.env.OWNER_UID as string, "n", ["spotify:track:x"])).toEqual(BUSY);
    expect(await actions.subtractPreviewAction(process.env.OWNER_UID as string, "a", [{ id: "b", name: "B" }])).toEqual(BUSY);
    expect(await actions.removeFromPlaylistAction(process.env.OWNER_UID as string, "p", "spotify:track:x", 0)).toEqual(BUSY);
    expect(calls).toBe(before);
  });

  it("Merge and Subtract refuse more than 50 playlists before any Spotify call", async () => {
    const ids = Array.from({ length: 51 }, (_, i) => `p${i}`);
    const m = await actions.mergeAction(process.env.OWNER_UID as string, ids);
    expect(m.ok).toBe(false);
    const s = await actions.subtractPreviewAction(process.env.OWNER_UID as string, "base", ids.map((id) => ({ id, name: id })));
    expect(s.ok).toBe(false);
    expect(calls).toBe(0);
  });
});
