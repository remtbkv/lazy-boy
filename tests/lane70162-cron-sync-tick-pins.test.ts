// Lane 70162 (hand mutants over src/app/api/): what /api/cron/sync's tick promises in its own
// comments and no test held. Each row is red on one mutant of src/app/api/cron/sync/route.ts and
// green at HEAD:
//   M15  a PAUSED device is not playback (`?.isPlaying`, audit 2026-08-19 T1.2): no harvest;
//   M18  a cooldown-skipped harvest withholds the lastHarvest stamp (harvest-gate.ts contract);
//   M20  a skipped harvest does not pile the library scan onto the throttle;
//   M19  a tick that lands nothing is ledgered as steady, not landed;
//   M09  a store error on the owner-alarm read is no verdict: the tick runs, no 503;
//   M13  a token getter that returns null with the follow-up row read failing is a 200 skip;
//   M14  a token row cleared during the tick (a dead refresh token) is the 503 owner alarm;
//   M21  a Spotify 429 on the harvest is a 200 skip, never a 5xx (cron-job.org auto-disables);
//   M22, M24  a throwing library scan is retried once per 10 minutes, not every tick (T2.9).
// The real store (the throwaway file) holds the stamps; Spotify, the token getter, the harvest
// and the library scan are stubbed.
import { beforeEach, describe, expect, it, vi } from "vitest";

const s = vi.hoisted(() => ({
  player: null as null | { isPlaying: boolean },
  recentCalls: 0,
  harvest: "real" as "real" | "cooldown" | "none-new",
  libraryScans: 0,
  ledger: [] as string[],
  token: "tok" as string | null,
  // Scripted answers for getSpotifyTokens, in call order; past the end, the real read.
  tokenReads: [] as ("throw" | "null" | "row")[],
  recent429: false,
  libraryThrows: false,
  SpotifyError: class SpotifyError extends Error {
    status = 500;
  },
  SpotifyError429: null as unknown as new (m: string) => Error,
}));
// client.ts:122 throws SpotifyError(429) when Spotify rate-limits a non-patient call.
s.SpotifyError429 = class extends s.SpotifyError {
  status = 429;
};

vi.mock("@/lib/auth", () => ({ getValidAccessTokenFor: async () => s.token }));
vi.mock("@/lib/spotify", () => ({
  SpotifyError: s.SpotifyError,
  spotifyClient: () => ({
    currentlyPlaying: async () =>
      s.player && {
        track: { id: "t1", title: "Song", artist: "Artist", uri: "spotify:track:t1", durationMs: 200_000 },
        isPlaying: s.player.isPlaying,
        progressMs: 60_000,
        durationMs: 200_000,
        context: null,
        privateSession: false,
      },
    recentlyPlayed: async () => {
      s.recentCalls++;
      if (s.recent429) throw new s.SpotifyError429("Spotify is rate-limiting — try again shortly.");
      return [];
    },
    contextName: async () => null,
  }),
}));
vi.mock("@/lib/sync/history", () => ({
  syncRecentPlays: async (client: { recentlyPlayed: (n: number) => Promise<unknown[]> }) => {
    // The cooldown skip makes no Spotify call (sync/history.ts:29).
    if (s.harvest === "cooldown") return { added: 0, skipped: "cooldown" };
    await client.recentlyPlayed(50);
    return { added: 0 };
  },
}));
vi.mock("@/lib/sync/library", () => ({
  syncLibrary: async () => {
    s.libraryScans++;
    if (s.libraryThrows) throw new Error("library scan failed");
  },
}));
vi.mock("@/lib/db", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/db")>();
  return {
    ...real,
    forUser: (uid: Parameters<typeof real.forUser>[0]) => {
      const store = real.forUser(uid);
      return {
        ...store,
        getSpotifyTokens: async () => {
          const next = s.tokenReads.shift();
          if (next === "throw") throw new Error("SQLITE_BUSY: the token row read failed");
          if (next === "null") return null;
          return store.getSpotifyTokens();
        },
        ledgerSyncCall: async (kind: string, added: number) => {
          s.ledger.push(kind);
          return store.ledgerSyncCall(kind as Parameters<typeof store.ledgerSyncCall>[0], added);
        },
      };
    },
  };
});

import { GET as cronSync } from "@/app/api/cron/sync/route";
import { resetStore } from "./adversarial/helpers";
import { ownerStore } from "./owner-store";

const call = () => cronSync(new Request("http://x/api/cron/sync", { headers: { authorization: "Bearer s" } }));
const gate = () => ownerStore().getHarvestGate();

describe("/api/cron/sync tick, the promises no test held (lane 70162)", () => {
  let t = 0;
  beforeEach(async () => {
    process.env.CRON_SECRET = "s";
    vi.useRealTimers();
    Object.assign(s, {
      player: null,
      recentCalls: 0,
      harvest: "real",
      libraryScans: 0,
      ledger: [],
      token: "tok",
      tokenReads: [],
      recent429: false,
      libraryThrows: false,
    });
    await resetStore();
    await ownerStore().setSpotifyTokens({ accessToken: "at", refreshToken: "rt", expiresAt: Date.now() + 3_600_000 });
    // The session's tail is closed (harvested after the last activity) and the backstop is not due.
    t = Date.now() - 2 * 60_000;
    await ownerStore().setHarvestGate({ lastActive: t - 60_000, lastHarvest: t });
    await ownerStore().setLibrarySyncedAt();
    // 70475-11, lane 70570: the first call pays the file's first store open (resetStore) plus three writes; 1.0-7.9 s alone at load 62-114, past the 10 s hook default in full runs.
  }, 60_000);

  it("M15: a paused device is not playback: no harvest, the tick is idle", async () => {
    s.player = { isPlaying: false };
    const res = await call();
    expect({ status: res.status, body: await res.json(), recentlyPlayedCalls: s.recentCalls }).toEqual({
      status: 200,
      body: { ok: true, added: 0, idle: true },
      recentlyPlayedCalls: 0,
    });
    expect((await gate()).lastActive).toBe(t - 60_000);
  });

  it("control: a playing device harvests and stamps lastActive", async () => {
    s.player = { isPlaying: true };
    expect((await call()).status).toBe(200);
    expect(s.recentCalls).toBe(1);
    expect((await gate()).lastActive).toBeGreaterThan(t);
  });

  it("M18 + M20: a cooldown-skipped harvest withholds the lastHarvest stamp and runs no library scan", async () => {
    s.player = { isPlaying: true };
    s.harvest = "cooldown";
    await ownerStore().setLibrarySyncedAt();
    // Library stale enough that only the skip can stop the scan.
    const { rawClient } = await import("./adversarial/helpers");
    await (await rawClient()).execute("DELETE FROM meta WHERE key IN ('library_synced_at', 'library_scan_attempt_at')");
    const res = await call();
    expect({ status: res.status, body: await res.json() }).toEqual({
      status: 200,
      body: { ok: true, added: 0, skipped: "cooldown" },
    });
    expect({ lastHarvest: (await gate()).lastHarvest, libraryScans: s.libraryScans }).toEqual({
      lastHarvest: t,
      libraryScans: 0,
    });
  });

  it("control: the same stale library is scanned on a harvest that was not skipped", async () => {
    s.player = { isPlaying: true };
    const { rawClient } = await import("./adversarial/helpers");
    await (await rawClient()).execute("DELETE FROM meta WHERE key IN ('library_synced_at', 'library_scan_attempt_at')");
    const res = await call();
    expect(await res.json()).toEqual({ ok: true, added: 0, library: "synced" });
    expect(s.libraryScans).toBe(1);
  });

  it("M19: a tick that lands nothing is ledgered sync_tick_steady", async () => {
    s.player = { isPlaying: true };
    await call();
    expect(s.ledger).toEqual(["sync_tick_steady"]);
  });

  it("M09: a store error on the owner-alarm read is no verdict: the tick runs and answers 200", async () => {
    s.player = { isPlaying: true };
    s.tokenReads = ["throw"];
    const res = await call();
    expect({ status: res.status, recentlyPlayedCalls: s.recentCalls }).toEqual({ status: 200, recentlyPlayedCalls: 1 });
  });

  it("M13: the token getter returns null and the row read then fails: a 200 skip, not the 503 alarm", async () => {
    s.token = null;
    s.tokenReads = ["row", "throw"];
    const res = await call();
    expect({ status: res.status, body: await res.json() }).toEqual({
      status: 200,
      body: { ok: true, skipped: "no token" },
    });
  });

  it("M21: a Spotify 429 on the harvest answers 200 skipped, never a 5xx the pinger counts toward auto-disable", async () => {
    s.player = { isPlaying: true };
    s.recent429 = true;
    const res = await call();
    expect({ status: res.status, body: await res.json() }).toEqual({
      status: 200,
      body: { ok: true, skipped: "rate-limited" },
    });
  });

  it("control: another Spotify failure on the harvest is a 500", async () => {
    s.player = { isPlaying: true };
    s.harvest = "real";
    const real = s.SpotifyError429;
    s.SpotifyError429 = class extends s.SpotifyError {
      status = 502;
    };
    s.recent429 = true;
    try {
      expect((await call()).status).toBe(500);
    } finally {
      s.SpotifyError429 = real;
    }
  });

  it("M22 + M24: a library scan that throws is tried once per 10 minutes, not on every tick (T2.9)", async () => {
    s.player = { isPlaying: true };
    s.libraryThrows = true;
    const { rawClient } = await import("./adversarial/helpers");
    const raw = await rawClient();
    await raw.execute("DELETE FROM meta WHERE key IN ('library_synced_at', 'library_scan_attempt_at')");
    const t0 = Date.now();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(t0);
    expect((await call()).status).toBe(500);
    expect(s.libraryScans).toBe(1);
    // The next ticks, past the 90-second tick window: 5 minutes on, still cooling.
    await raw.execute("DELETE FROM meta WHERE key = 'lock:tick'");
    vi.setSystemTime(t0 + 5 * 60_000);
    expect(await (await call()).json()).toEqual({ ok: true, added: 0, library: "cooling" });
    expect(s.libraryScans).toBe(1);
    // 11 minutes on, tried again.
    await raw.execute("DELETE FROM meta WHERE key = 'lock:tick'");
    vi.setSystemTime(t0 + 11 * 60_000);
    expect((await call()).status).toBe(500);
    expect(s.libraryScans).toBe(2);
  });

  it("M14: a token row cleared during the tick (a dead refresh token) is the 503 owner alarm", async () => {
    s.token = null;
    s.tokenReads = ["row", "null"];
    const res = await call();
    expect({ status: res.status, body: await res.json() }).toEqual({
      status: 503,
      body: { ok: false, error: "no token" },
    });
  });
});
