// Lane 70631 (hand mutants over the request routes): two promises of src/app/api/now-playing/route.ts
// no test held. Stubs as in tests/now-playing-route.test.ts.
// - 70631-2 (mutant NP1): a Spotify failure other than a 429 is "could not tell", a 503 with no
//   Retry-After (CLAUDE.md: "503 when it cannot tell (... Spotify or the store fails) ... 429 with
//   Retry-After when rate-limited"). The existing case throws a plain Error, so `e.status >= 429`
//   at :94 (a Spotify 502 answered 429 with the client's cooldown as Retry-After) passed.
// - 70631-3 (mutant NP3): a context name resolved from Spotify is written to the store (:74), so
//   the next 6 s poll reads it from the cache (:9-13 "Resolves the playback context ... once and
//   caches it, so the poll doesn't re-hit Spotify for a name it already knows"). Dropping the write
//   still answered the right name, so every poll re-asked Spotify.
// - 70631-4 (mutant NP5): the poll's client is fail-fast (patient = false at :54); src/lib/spotify/
//   client.ts:11-13 "Interactive paths (... now-playing) must FAIL FAST ... never hang for minutes".
import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  currentlyPlaying: (async () => null) as () => Promise<unknown>,
  contexts: new Map<string, string | null>(),
  contextCalls: 0,
  clientArgs: [] as unknown[][],
}));

vi.mock("@/lib/auth", () => ({
  auth: async () => ({ user: {}, uid: "aaaaaaaaaaaa", admin: true }),
  spotifyAccessTokenFor: async () => "tok",
}));
const spotifyStub = vi.hoisted(() => ({
  SpotifyError: class SpotifyError extends Error {
    constructor(
      public status: number,
      message: string,
    ) {
      super(message);
    }
  },
  cooldownMs: 0,
}));

vi.mock("@/lib/spotify", () => ({
  SpotifyError: spotifyStub.SpotifyError,
  spotifyCooldownMs: () => spotifyStub.cooldownMs,
  spotifyClient: (...args: unknown[]) => ({
    currentlyPlaying: () => {
      state.clientArgs.push(args);
      return state.currentlyPlaying();
    },
    contextName: async () => {
      state.contextCalls++;
      return { name: "Mix", type: "playlist" };
    },
  }),
}));
vi.mock("@/lib/db", () => ({
  forUser: () => ({
    getContextName: async (uri: string) => (state.contexts.has(uri) ? state.contexts.get(uri) : undefined),
    recordContexts: async (rows: { uri: string; name: string | null }[]) => {
      for (const r of rows) state.contexts.set(r.uri, r.name);
    },
  }),
}));

const { GET } = await import("@/app/api/now-playing/route");
const { clearNowPlayingMemo } = await import("@/lib/now-playing-memo");
// Production's per-user 5 s answer memo (Phase 4a) would replay one case's answer to the next.
beforeEach(() => clearNowPlayingMemo());

const PLAYING = {
  track: { id: "t1", name: "Song" },
  isPlaying: true,
  progressMs: 60_000,
  durationMs: 200_000,
  context: { type: "playlist", uri: "spotify:playlist:p1" },
};

beforeEach(() => {
  state.currentlyPlaying = async () => PLAYING;
  state.contexts = new Map();
  state.contextCalls = 0;
  state.clientArgs = [];
  spotifyStub.cooldownMs = 0;
});

describe("/api/now-playing pins (lane 70631)", () => {
  it("70631-2: a Spotify 5xx is a 503 without Retry-After, not a 429", async () => {
    // A cooldown left by an earlier 429 must not ride out on an unrelated failure.
    spotifyStub.cooldownMs = 30_000;
    for (const status of [500, 502, 503]) {
      state.currentlyPlaying = async () => {
        throw new spotifyStub.SpotifyError(status, `Spotify ${status}`);
      };
      const res = await GET();
      expect({ status: res.status, retryAfter: res.headers.get("Retry-After") }).toEqual({ status: 503, retryAfter: null });
    }
  });

  it("70631-3: a context name resolved once is cached, so the next poll makes no Spotify name call", async () => {
    const first = await (await GET()).json();
    const second = await (await GET()).json();
    expect(first.playing.context).toEqual({ name: "Mix", type: "playlist" });
    expect(second.playing.context).toEqual({ name: "Mix", type: "playlist" });
    expect(state.contexts.get("spotify:playlist:p1")).toBe("Mix");
    expect(state.contextCalls).toBe(1);
  });

  it("70631-4: the poll's Spotify client is the fail-fast one, for the gated uid, labeled now-playing", async () => {
    await GET();
    // spotifyClient(uid, token, patient, source): a patient client sleeps through a throttle
    // (client.ts: up to 12 retries of up to 30 s) inside a poll that must answer at once.
    expect(state.clientArgs).toEqual([["aaaaaaaaaaaa", "tok", false, "now-playing"]]);
  });
});
