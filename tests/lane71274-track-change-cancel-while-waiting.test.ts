// Lane 71274, finding 71274-1 (hand mutant 10 over 316332c3): trackChangeRefresh "Returns the cancel"
// (src/lib/budget/sync-interval.ts:33), and den-home.tsx:926 returns that cancel as the song-change
// effect's cleanup, so it runs on the next song change and when Home unmounts. Under a longer server
// interval (economy, freeze) the refresh first waits (sync-interval.ts:44
// `t = setTimeout(() => at(true, then), wait);`). No test cancelled during that wait with no later song
// change: with `t =` dropped the cancel misses the waiting timer and the refresh still runs after it,
// and the 7 test files that reach sync-interval.ts all pass (lane7658's economy case passes because
// each late refresh re-reads lastAt). Fake timers; `run` is a stub.
// Landed by lane 71321 for finding 71274-1 (branch point e499d0b8, where the cites above still match).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SYNC_INTERVAL_MS } from "@/lib/budget/modes";
import { noteSyncReply, trackChangeRefresh } from "@/lib/budget/sync-interval";

const MIN = 60_000;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-12-17T15:00:00Z"));
  noteSyncReply({ intervalMs: SYNC_INTERVAL_MS.normal });
});
afterEach(() => {
  noteSyncReply({ intervalMs: SYNC_INTERVAL_MS.normal });
  vi.useRealTimers();
});

describe("71274-1: a cancel during the interval's wait stops the refresh", () => {
  for (const mode of ["economy", "freeze"] as const) {
    it(`${mode}: cancelled 1 min into the wait (Home unmounts), nothing runs and no timer is left`, () => {
      noteSyncReply({ intervalMs: SYNC_INTERVAL_MS[mode] });
      let lastAt = Date.now() - 1 * MIN; // last refresh 1 min ago: this one waits 4 min
      const runs: number[] = [];
      const t0 = Date.now();
      const cancel = trackChangeRefresh(
        () => {
          lastAt = Date.now();
          runs.push(Date.now() - t0);
        },
        () => lastAt,
        () => true,
      );
      expect(runs).toEqual([]);
      vi.advanceTimersByTime(1 * MIN);
      cancel();
      vi.advanceTimersByTime(30 * MIN);
      expect(runs, "the refresh ran after its cancel").toEqual([]);
      expect(vi.getTimerCount()).toBe(0);
    });
  }

  it("control: uncancelled, the waited refresh runs at 4 min and its echo one interval later", () => {
    noteSyncReply({ intervalMs: SYNC_INTERVAL_MS.economy });
    let lastAt = Date.now() - 1 * MIN;
    const runs: number[] = [];
    const t0 = Date.now();
    trackChangeRefresh(
      () => {
        lastAt = Date.now();
        runs.push(Date.now() - t0);
      },
      () => lastAt,
      () => true,
    );
    vi.advanceTimersByTime(30 * MIN);
    expect(runs).toEqual([4 * MIN, 9 * MIN]);
  });
});
