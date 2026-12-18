// Lane 70357 (hand mutants over src/lib/read-costs.ts at 523a6e6). The store-backed tests
// (lane70188, lane70198, lane70200, lane70293) compute several expected charges by calling the
// same read-costs function the store calls, so a wrong coefficient or constant inside it moves
// both sides and stays green. Each row here is a known answer the file's own comments or
// docs/READ_QUOTA.md state, computed by hand: the calibration store (read-costs.ts:33-44, READ_QUOTA
// "State when this was written"), the measured steady tick (:58-70 at 892f8364), and the per-path figures each
// comment quotes. Every value is a modeled rows-read charge /usage lists under its reader.
import { describe, expect, it } from "vitest";
import {
  allTimeListRebuildRows,
  allTimeRecomputeRows,
  CALIBRATION,
  contextsFullPassRows,
  dailyStatsRows,
  dayPlaysRows,
  landedSyncTickRows,
  residualVerdict,
  STEADY_SYNC_TICK_ROWS,
  TYPICAL_PLAYS_PER_DAY,
  USAGE_CHECK_ROWS,
} from "@/lib/read-costs";

describe("70357: the calibration store is the Aug 6 reading (read-costs.ts:33-44)", () => {
  it("7,194 plays, 6,951 with a context, 15,019 tracks, 15,327 memberships, 180 playlists", () => {
    expect(CALIBRATION).toEqual({ plays: 7_194, contextedPlays: 6_951, tracks: 15_019, libraryMembers: 15_327, playlists: 180 });
  });
  it("~90 plays a typical day (read-costs.ts:46-48)", () => {
    expect(TYPICAL_PLAYS_PER_DAY).toBe(90);
  });
});

describe("70357: the sync path's charges", () => {
  it("a tick that lands nothing is the measured 159 (read-costs.ts:63-70 at 892f8364)", () => {
    expect(STEADY_SYNC_TICK_ROWS).toBe(159);
  });
  it("a landed tick is the steady 159 plus the 50-row orphan pass: 209", () => {
    expect(landedSyncTickRows()).toBe(209);
  });
  // Lane 71482 (P2b): the recompute sums the stored listened_ms, one scan of plays with no tracks
  // probe. It was a plays scan plus a tracks probe a row: 2 x 1,000 = 2,000 (lane 70146's plan
  // read 1,950), 14,388 at the calibration store.
  it("the all-time recompute is a plays scan without probes: 1 x 1,000 = 1,000", () => {
    expect(allTimeRecomputeRows(1_000)).toBe(1_000);
    expect(allTimeRecomputeRows()).toBe(7_194); // the calibration store's plays rows
  });
  it("the daily context pass is plays + contexted plays: 1,000 + 750 = 1,750, the plan's figure", () => {
    expect(contextsFullPassRows(1_000, 750)).toBe(1_750);
    expect(contextsFullPassRows()).toBe(14_145); // "7,194 + 6,951 ≈ 14.1K"
  });
});

describe("70357: the derived list and the render reads", () => {
  it("the all-time list is ≈3.5 rows a play: 3,500 for 1,000 plays, ~25K at calibration", () => {
    expect(allTimeListRebuildRows(1_000)).toBe(3_500);
    expect(allTimeListRebuildRows()).toBe(25_179);
  });
  it("a day is ~180 at the typical day size; the store charges dayPlaysRows() with no size (db.ts readPlaysByDay)", () => {
    expect(dayPlaysRows()).toBe(180);
    expect(dayPlaysRows(40)).toBe(80);
  });
  it("the 14-day strip reads (14 + 2) days with a probe each: ~2.9K at the typical day size, 2 per row given", () => {
    expect(dailyStatsRows()).toBe(2_880);
    expect(dailyStatsRows(229)).toBe(458);
  });
  it("the usage check's own reads: 30, the constant itself (read-costs.ts:292 at 1b57aa29); its comment gives ~15 range rows plus two upserts and no total", () => {
    expect(USAGE_CHECK_ROWS).toBe(30);
  });
});

describe("70357: the alarm's traffic bar is strict (read-costs.ts:354-356, :377 at 1b57aa29; READ_QUOTA `platform_day_total > 200,000`)", () => {
  it("a day of exactly 200,000 platform rows never alarms, even 1.1M over-charged", () => {
    expect(residualVerdict(200_000, 1_300_000)).toEqual({ residual: -1_100_000, threshold: 1_000_000, alarm: false });
  });
  it("one row more and the same over-charge alarms", () => {
    expect(residualVerdict(200_001, 1_300_001).alarm).toBe(true);
  });
});
