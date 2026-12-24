// Lane 72729 (review of lane 72722's Q4, nit). The re-ask that confirms an empty answer is a
// `?fresh=1` poll, but past the user's ten fresh calls a minute (lib/user-bucket.ts) the route
// answers it from its 5 s memo (route.ts), which can be the very empty answer being re-asked:
// one Spotify sample then counted twice and "confirmed" a stop. The route now marks a replay
// (`memoLeftMs`), and a replayed empty answer starts a run but never confirms one.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { EMPTY_CONFIRM_MS, EMPTY_STALE_MS, NO_SCREEN_MEMORY, screenAnswer } from "@/lib/now-playing-poll";

vi.mock("@/lib/auth", () => ({
  auth: async () => ({ user: {}, uid: "aaaaaaaaaaaa", admin: true }),
  spotifyAccessTokenFor: async () => "tok",
}));
vi.mock("@/lib/spotify", () => ({
  SpotifyError: class SpotifyError extends Error {},
  spotifyCooldownMs: () => 0,
  spotifyClient: () => ({ currentlyPlaying: async () => null, contextName: async () => null }),
}));
vi.mock("@/lib/db", () => ({
  forUser: () => ({ getContextName: async () => undefined, recordContexts: async () => {} }),
}));

const { GET } = await import("@/app/api/now-playing/route");
const { clearNowPlayingMemo } = await import("@/lib/now-playing-memo");
const { clearUserBuckets } = await import("@/lib/user-bucket");

const T0 = Date.UTC(2026, 11, 24, 6, 0);
const song = { track: { id: "A", title: "A", artist: "x", albumImage: null }, isPlaying: true, progressMs: 60_000, durationMs: 200_000, context: null };
const fresh = async () => (await GET(new Request("http://127.0.0.1:3000/api/now-playing?fresh=1"))).json();

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(T0);
  clearNowPlayingMemo();
  clearUserBuckets();
});

describe("72729: a memoized empty answer is not a confirmation", () => {
  it("the route marks a replay with the time left on the memo, and only a replay", async () => {
    for (let i = 0; i < 10; i++) expect((await fresh()).memoLeftMs).toBeUndefined(); // ten reach Spotify
    vi.setSystemTime(T0 + 600);
    const replay = await fresh(); // the eleventh: the memo of the 10th answer, 600 ms old
    expect(replay).toMatchObject({ playing: null, memoLeftMs: 5_000 - 600 });
  });

  it("first empty, then the same sample replayed 600 ms later: held, not applied", () => {
    const first = screenAnswer(song, null, T0, NO_SCREEN_MEMORY);
    expect(first.action).toBe("hold");
    const replay = screenAnswer(song, null, T0 + 600, first.mem, 5_000 - 600);
    expect(replay.action).toBe("hold");
    // the next real answer, after the memo lapsed (5.1 s after the first): it confirms, the run
    // still alive because the tab held it again at 600 ms
    expect(screenAnswer(song, null, T0 + 5_100, replay.mem).action).toBe("apply");
  });

  it("a real empty re-ask still confirms as before; a replayed first empty starts a run", () => {
    const first = screenAnswer(song, null, T0, NO_SCREEN_MEMORY);
    expect(screenAnswer(song, null, T0 + EMPTY_CONFIRM_MS, first.mem).action).toBe("apply");
    expect(screenAnswer(song, null, T0, NO_SCREEN_MEMORY, 5_000).action).toBe("hold");
  });

  // Lane 72731: the staleness runs from when the replay's re-ask was due (the memo lapsed).
  it("a run left alone past EMPTY_STALE_MS after its re-ask was due is a new first", () => {
    const first = screenAnswer(song, null, T0, NO_SCREEN_MEMORY);
    const replay = screenAnswer(song, null, T0 + 600, first.mem, 5_000 - 600);
    expect(screenAnswer(song, null, T0 + 5_100 + EMPTY_STALE_MS + 1, replay.mem).action).toBe("hold");
  });
});
