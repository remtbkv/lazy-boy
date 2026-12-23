// Lane 71791, lane 71786's finding F5: Home's actions answered "could not check the session" as "no
// data". history-actions.ts's gated() returned null for a refused session and for an unavailable gate
// alike, so when the identity read failed once while Home mounted, dockDataAction resolved an empty
// library (every sheet then read "Loading your playlists…" for the visit: its Retry shows only on a
// rejected load, dock-loader.tsx), and dayTracksAction resolved [] for the day, which Home stored in
// its cache and in sessionStorage and showed as an empty day until the tab closed.
//
// Through the real Auth.js (authz harness) with the identity statement failing: the gate is
// "unavailable" (requireActionUser's retry), and the actions that feed a cache or a loader reject so
// their callers show the failure. A refused session still gets the empty answer, and the 2-minute
// refresh still answers its own failed result (its callers fire it with `void`).
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const fail = vi.hoisted(() => ({ identity: false }));

vi.mock("next/headers", async () => (await import("./authz-context")).nextHeadersMock());
vi.mock("next/server", async (orig) => (await import("./authz-context")).nextServerMock(await orig()));
vi.mock("@/lib/app-db", async (orig) => {
  const real = (await orig()) as typeof import("@/lib/app-db");
  return {
    ...real,
    readIdentityRow: async (uid: string) => {
      if (fail.identity) throw new Error("app database unavailable (stub)");
      return real.readIdentityRow(uid);
    },
  };
});

import { DAILY_STATS_DAYS } from "@/lib/history-days";
import { REM_DAY, become, installSpotify, seedRem } from "./authz-harness";

vi.setConfig({ hookTimeout: 60_000, testTimeout: 60_000 });

beforeAll(() => installSpotify());
beforeEach(async () => {
  fail.identity = false;
  await seedRem();
  await become("rem");
});

const actions = () => import("@/app/(app)/history-actions");
const settle = (p: Promise<unknown>) =>
  p.then(
    (value) => ({ resolved: true as const, value }),
    (e: Error) => ({ resolved: false as const, message: e.message }),
  );

describe("Home's actions when the gate could not run (lane 71786 F5)", () => {
  it("control: Rem's library and day come back while the gate runs", async () => {
    const a = await actions();
    expect((await a.dockDataAction()).playlists.length).toBeGreaterThan(0);
    expect((await a.dayTracksAction(REM_DAY)).length).toBeGreaterThan(0);
  });

  it("dockDataAction rejects instead of answering an empty library", async () => {
    const a = await actions();
    fail.identity = true;
    const out = await settle(a.dockDataAction());
    console.log(`[F5] dockDataAction with the gate unavailable: ${JSON.stringify(out)}`);
    expect(out.resolved).toBe(false);
  });

  it("the day, all-time, strip and search reads reject instead of answering []", async () => {
    const a = await actions();
    fail.identity = true;
    const outs = {
      day: await settle(a.dayTracksAction(REM_DAY)),
      allTime: await settle(a.allTimePlaysAction()),
      daily: await settle(a.dailyStatsAction(DAILY_STATS_DAYS)),
      search: await settle(a.searchPlaysAction("REM")),
    };
    console.log(`[F5] reads with the gate unavailable: ${JSON.stringify(outs)}`);
    for (const [k, o] of Object.entries(outs)) expect(o.resolved, k).toBe(false);
  });

  it("control: refreshHistoryAction answers its failed result, never a rejection", async () => {
    const a = await actions();
    fail.identity = true;
    const r = await a.refreshHistoryAction("latest", 14);
    expect(r.ok).toBe(false);
  });

  it("control: a refused session still gets the empty answers", async () => {
    await become("anon");
    const a = await actions();
    expect(await a.dockDataAction()).toEqual({ playlists: [], backupPref: false, syncedAt: null });
    expect(await a.dayTracksAction(REM_DAY)).toEqual([]);
    expect((await a.refreshHistoryAction("latest", 14)).ok).toBe(false);
  });
});
