// Lane 8308, finding 7898-3 (audit lane 7898). actions.ts's playbackError exists because "The old
// code labeled every 403 'needs Premium and an active device', which misleads" (actions.ts, above
// playbackError): Spotify carries the cause in error.reason. playerControl and resumePlaylistAction
// used it, while addToQueueAction, playTrackAction and playFromPlaylistAction answered EVERY 403 or
// 404 with "No active device — start playing on Spotify first.", so a free account (403
// PREMIUM_REQUIRED) clicking Play or Add to queue on a search row was told to start a device it
// already had playing. A 404 (no active device) must still say so.
//
// Real actions -> getSpotify -> Service -> Resources -> HttpClient; the player endpoints answer with
// Spotify's error bodies (the client retries a 403 once after 500 ms).
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("next/server", () => ({ after: () => {} }));
vi.mock("next/navigation", () => ({ unstable_rethrow: () => {}, redirect: () => {} }));
vi.mock("@/lib/require-user", async () => {
  const { ownerUid } = await import("./owner-store");
  return { requireActionUser: async () => ({ uid: ownerUid(), admin: true }) };
});
vi.mock("@/lib/auth", async () => {
  const { ownerUid } = await import("./owner-store");
  const t = () => ({ uid: ownerUid(), accessToken: "t" });
  return { signIn: async () => {}, signOut: async () => {}, readSpotifyAccessToken: async () => t() };
});

const premiumRequired = () =>
  vi.stubGlobal("fetch", async () =>
    Response.json(
      { error: { status: 403, message: "Player command failed: Premium required", reason: "PREMIUM_REQUIRED" } },
      { status: 403 },
    ),
  );

const noActiveDevice = () =>
  vi.stubGlobal("fetch", async () =>
    Response.json(
      { error: { status: 404, message: "Player command failed: No active device found", reason: "NO_ACTIVE_DEVICE" } },
      { status: 404 },
    ),
  );

type Actions = typeof import("@/app/(app)/actions");
const calls: [string, (a: Actions) => Promise<unknown>][] = [
  ["addToQueueAction", (a) => a.addToQueueAction(process.env.OWNER_UID as string, "spotify:track:aaa")],
  ["playTrackAction", (a) => a.playTrackAction(process.env.OWNER_UID as string, "spotify:track:aaa")],
  ["playFromPlaylistAction", (a) => a.playFromPlaylistAction(process.env.OWNER_UID as string, "p1", "spotify:track:aaa")],
];

describe("7898-3: the search-row play and queue actions read Spotify's player error", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("control: playerSetPlayingAction (playerControl) names Premium", async () => {
    premiumRequired();
    const { playerSetPlayingAction } = await import("@/app/(app)/actions");
    expect(await playerSetPlayingAction(process.env.OWNER_UID as string, true)).toEqual({ ok: false, error: "Spotify Premium is required for playback." });
  });

  it.each(calls)("%s names Premium on a 403 PREMIUM_REQUIRED, not a missing device", async (name, call) => {
    premiumRequired();
    const out = await call(await import("@/app/(app)/actions"));
    console.log(`[8308 403] ${name} -> ${JSON.stringify(out)}`);
    expect(out).toEqual({ ok: false, error: "Spotify Premium is required for playback." });
  });

  it.each(calls)("%s still names a missing device on a 404", async (name, call) => {
    noActiveDevice();
    const out = (await call(await import("@/app/(app)/actions"))) as { ok: boolean; error?: string };
    console.log(`[8308 404] ${name} -> ${JSON.stringify(out)}`);
    expect(out.ok).toBe(false);
    expect(out.error).toMatch(/^No active device — /);
  });
});
