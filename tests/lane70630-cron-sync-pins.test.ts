// Lane 70630 (hand mutants over the cron routes): what /api/cron/sync's tick promises and no test
// held, after lane 70162's pins (tests/lane70162-cron-sync-tick-pins.test.ts). Green at HEAD, red
// on one mutant of src/app/api/cron/sync/route.ts:
//   S06  a failed player check reads as "not playing", so the gate decides; the tick still answers
//        200 (:124-127, the probe's own quota bucket; CAPACITY.md's dated note, 70458-4);
//   S07  a Spotify 429 whose lastHarvest stamp also fails still answers 200 rate-limited, never a
//        5xx the pinger counts toward auto-disable (:182-184);
//   S08  a 500 names the error that failed the tick, the Zenbook unit's only clue;
//   S11, S12  the library scan's client waits out a 429 (patient) and is paced 150 ms.
// The real store (the throwaway file) holds the stamps; Spotify, the token getter, the harvest
// and the library scan are stubbed, as in lane 70162's file.
import { beforeEach, describe, expect, it, vi } from "vitest";

const s = vi.hoisted(() => ({
  playerThrows: false,
  recentCalls: 0,
  recentError: null as null | Error,
  gateWriteDown: false,
  clients: [] as { patient: boolean; source: string }[],
  libraryOpts: [] as unknown[],
  SpotifyError: class SpotifyError extends Error {
    status: number;
    constructor(m: string, status: number) {
      super(m);
      this.status = status;
    }
  },
}));

vi.mock("@/lib/auth", () => ({ getValidAccessTokenFor: async () => "tok" }));
vi.mock("@/lib/spotify", () => ({
  SpotifyError: s.SpotifyError,
  spotifyClient: (_uid: string, _token: unknown, patient: boolean, source: string) => {
    s.clients.push({ patient, source });
    return {
      currentlyPlaying: async () => {
        if (s.playerThrows) throw new s.SpotifyError("Spotify answered 502", 502);
        return null;
      },
      recentlyPlayed: async () => {
        s.recentCalls++;
        if (s.recentError) throw s.recentError;
        return [];
      },
      contextName: async () => null,
    };
  },
}));
vi.mock("@/lib/sync/history", () => ({
  syncRecentPlays: async (client: { recentlyPlayed: (n: number) => Promise<unknown[]> }) => {
    await client.recentlyPlayed(50);
    return { added: 0 };
  },
}));
vi.mock("@/lib/sync/library", () => ({
  syncLibrary: async (_sp: unknown, _store: unknown, _progress: unknown, opts: unknown) => {
    s.libraryOpts.push(opts);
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
        setHarvestGate: (g: Parameters<typeof store.setHarvestGate>[0]) =>
          s.gateWriteDown ? Promise.reject(new Error("store unreachable")) : store.setHarvestGate(g),
      };
    },
  };
});

import { GET as cronSync } from "@/app/api/cron/sync/route";
import { rawClient, resetStore } from "./adversarial/helpers";
import { ownerStore } from "./owner-store";

const call = async () => {
  const res = await cronSync(new Request("http://x/api/cron/sync", { headers: { authorization: "Bearer s" } }));
  return { status: res.status, body: await res.json() };
};

describe("/api/cron/sync tick, more promises no test held (lane 70630)", () => {
  beforeEach(async () => {
    process.env.CRON_SECRET = "s";
    Object.assign(s, {
      playerThrows: false,
      recentCalls: 0,
      recentError: null,
      gateWriteDown: false,
      clients: [],
      libraryOpts: [],
    });
    await resetStore();
    await ownerStore().setSpotifyTokens({ accessToken: "at", refreshToken: "rt", expiresAt: Date.now() + 3_600_000 });
    // The session's tail is open (played after the last harvest), so an idle tick harvests once.
    const t = Date.now() - 2 * 60_000;
    await ownerStore().setHarvestGate({ lastActive: t, lastHarvest: t - 60_000 });
    await ownerStore().setLibrarySyncedAt();
  }, 60_000);

  it("S06: a player check Spotify fails reads as not playing: the gate decides, the tick answers 200", async () => {
    s.playerThrows = true;
    expect(await call()).toEqual({ status: 200, body: { ok: true, added: 0, library: "fresh" } });
    expect(s.recentCalls).toBe(1);
  });

  it("S07: a 429 whose lastHarvest stamp also fails still answers 200 rate-limited", async () => {
    s.recentError = new s.SpotifyError("Spotify is rate-limiting — try again shortly.", 429);
    s.gateWriteDown = true;
    expect(await call()).toEqual({ status: 200, body: { ok: true, skipped: "rate-limited" } });
  });

  it("control: the same 429 with the stamp landing answers the same", async () => {
    s.recentError = new s.SpotifyError("Spotify is rate-limiting — try again shortly.", 429);
    expect(await call()).toEqual({ status: 200, body: { ok: true, skipped: "rate-limited" } });
  });

  it("S08: a tick that fails answers 500 naming the error", async () => {
    s.recentError = new s.SpotifyError("Spotify answered 502", 502);
    expect(await call()).toEqual({ status: 500, body: { ok: false, error: "Spotify answered 502" } });
  });

  it("S11 + S12: the library scan's client is patient, and the scan is paced 150 ms", async () => {
    const raw = await rawClient();
    await raw.execute("DELETE FROM meta WHERE key IN ('library_synced_at', 'library_scan_attempt_at')");
    expect(await call()).toEqual({ status: 200, body: { ok: true, added: 0, library: "synced" } });
    expect(s.clients.find((c) => c.source === "cron-library-scan")).toEqual({ patient: true, source: "cron-library-scan" });
    expect(s.libraryOpts).toEqual([{ paceMs: 150 }]);
  });
});
