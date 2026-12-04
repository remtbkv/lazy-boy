// Lane 8124 (finding 8101-1, test from lane 8101): a harvest that throws AFTER its
// recently-played call left lastHarvest unstamped, so the open tail branch re-called the quota'd
// endpoint on every idle tick. src/lib/harvest-gate.ts says a THROWING harvest still stamps; the
// cron route stamped only a SpotifyError, on the reasoning that any other error came "before the
// call (the cooldown read)". Here the REAL syncRecentPlays runs against the real store; the one
// scripted failure is either the store write that follows Spotify's answer (recordPlays), the
// pre-call cooldown read (the control row: it must stay unstamped), or recently-played itself.
// The test counts recently-played calls. Red at f001bc2: 2 calls where the contract allows 1.
import { beforeEach, describe, expect, it, vi } from "vitest";

const sp = vi.hoisted(() => ({
  recentCalls: 0,
  fail: "play-write" as "play-write" | "cooldown-read" | "spotify" | "network",
  SpotifyError: class SpotifyError extends Error {
    status = 500;
  },
}));
vi.mock("@/lib/auth", () => ({ getValidAccessTokenFor: async () => "tok" }));
vi.mock("@/lib/db", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/db")>();
  return {
    ...real,
    // The pre-call read syncRecentPlays makes before it spends anything.
    getSpotifyCooldownUntil: async () => {
      if (sp.fail === "cooldown-read") throw new Error("SQLITE_BUSY: the cooldown read failed");
      return real.getSpotifyCooldownUntil();
    },
  };
});
vi.mock("@/lib/spotify", () => ({
  SpotifyError: sp.SpotifyError,
  spotifyClient: () => ({
    currentlyPlaying: async () => null, // idle
    recentlyPlayed: async () => {
      sp.recentCalls++;
      if (sp.fail === "spotify") throw new sp.SpotifyError("recently-played answered 500");
      // client.ts rethrows a fetch network error or its 10 s timeout raw, not as a SpotifyError.
      if (sp.fail === "network") throw new TypeError("fetch failed");
      return [
        {
          track: { id: "t1", title: "Song", artist: "Artist", uri: "spotify:track:t1", durationMs: 200_000 },
          playedAt: new Date(Date.now() - 5 * 60_000).toISOString(),
          contextType: null,
          contextUri: null,
        },
      ];
    },
    contextName: async () => null,
  }),
}));
vi.mock("@/lib/sync/history", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/sync/history")>();
  return {
    ...real,
    // The real harvest over a store whose play write fails (a Turso timeout, a constraint error).
    syncRecentPlays: (client: Parameters<typeof real.syncRecentPlays>[0], store: Parameters<typeof real.syncRecentPlays>[1]) =>
      real.syncRecentPlays(client, {
        ...store,
        recordPlays: async (rows: Parameters<typeof store.recordPlays>[0]) => {
          if (sp.fail === "play-write") throw new Error("SQLITE_BUSY: the play write failed after Spotify answered");
          return store.recordPlays(rows);
        },
      }),
  };
});
vi.mock("@/lib/sync/library", () => ({ syncLibrary: async () => {} }));

import { GET as cronSync } from "@/app/api/cron/sync/route";
import { rawClient, resetStore } from "./adversarial/helpers";
import { ownerStore } from "./owner-store";

const call = () => cronSync(new Request("http://x/api/cron/sync", { headers: { authorization: "Bearer s" } }));
const nextTick = async () => (await rawClient()).execute("DELETE FROM meta WHERE key = 'lock:tick'");

describe("a harvest that throws after Spotify answered", () => {
  let t = 0;
  beforeEach(async () => {
    process.env.CRON_SECRET = "s";
    sp.recentCalls = 0;
    await resetStore();
    await ownerStore().setSpotifyTokens({ accessToken: "at", refreshToken: "rt", expiresAt: Date.now() + 3_600_000 });
    t = Date.now() - 2 * 60_000;
    await ownerStore().setHarvestGate({ lastActive: t, lastHarvest: t }); // the session's tail is open
  });

  it("stamps lastHarvest, so the next idle tick does not call recently-played again", async () => {
    sp.fail = "play-write";
    expect((await call()).status).toBe(500);
    expect(sp.recentCalls).toBe(1);
    // The next pinger tick, past the 90-second tick window.
    await nextTick();
    await call();
    expect({ recentlyPlayedCalls: sp.recentCalls, lastHarvestMoved: (await ownerStore().getHarvestGate()).lastHarvest > t }).toEqual({
      recentlyPlayedCalls: 1,
      lastHarvestMoved: true,
    });
  });

  it("control: a recently-played call that fails still stamps", async () => {
    sp.fail = "spotify";
    expect((await call()).status).toBe(500);
    await nextTick();
    await call();
    expect({ recentlyPlayedCalls: sp.recentCalls, lastHarvestMoved: (await ownerStore().getHarvestGate()).lastHarvest > t }).toEqual({
      recentlyPlayedCalls: 1,
      lastHarvestMoved: true,
    });
  });

  // Lane 8152 (finding 8136-2): the "spotify" row above stamps through `e instanceof SpotifyError`
  // alone, so it cannot tell whether the route counts a call that threw before it resolved. A raw
  // network error inside the call is not a SpotifyError: only `called` can stamp it.
  it("a recently-played call that throws a network error (not a SpotifyError) still stamps", async () => {
    sp.fail = "network";
    expect((await call()).status).toBe(500);
    await nextTick();
    await call();
    expect({ recentlyPlayedCalls: sp.recentCalls, lastHarvestMoved: (await ownerStore().getHarvestGate()).lastHarvest > t }).toEqual({
      recentlyPlayedCalls: 1,
      lastHarvestMoved: true,
    });
  });

  it("control: a failed cooldown read before the call stamps nothing, so the tail is harvested once the store recovers", async () => {
    sp.fail = "cooldown-read";
    expect((await call()).status).toBe(500);
    expect({ recentlyPlayedCalls: sp.recentCalls, lastHarvest: (await ownerStore().getHarvestGate()).lastHarvest }).toEqual({
      recentlyPlayedCalls: 0,
      lastHarvest: t,
    });
    sp.fail = "play-write";
    await nextTick();
    await call();
    expect(sp.recentCalls).toBe(1);
  });
});
