// Lane 7658, finding F1 of lane 7613 (client half): Home forced its history refresh on every song
// change and again 4 s later, past the interval /api/sync sets for economy and freeze (5 minutes;
// modes.ts: how often "Home re-reads its history"). trackChangeRefresh (sync-interval.ts) is the
// song-change schedule den-home.tsx runs: normally at once plus the 4 s echo, as before; under a
// longer interval each waits until that interval has passed since the last refresh.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SYNC_INTERVAL_MS } from "@/lib/budget/modes";
import { noteSyncReply, trackChangeRefresh } from "@/lib/budget/sync-interval";

const SEC = 1000;
const MIN = 60 * SEC;

// A stand-in for den-home's doRefresh: each run stamps the last-refresh time, as lastRefreshAt does.
function harness(lastAgoMs: number, visible = () => true) {
  const runs: number[] = [];
  let last = Date.now() - lastAgoMs;
  const t0 = Date.now();
  const cancel = trackChangeRefresh(
    () => {
      runs.push(Date.now() - t0);
      last = Date.now();
    },
    () => last,
    visible,
  );
  return { runs, cancel };
}

describe("a song change's history refresh follows /api/sync's interval", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-01T10:00:00Z"));
  });
  afterEach(() => {
    vi.useRealTimers();
    noteSyncReply({ intervalMs: SYNC_INTERVAL_MS.normal });
  });

  // Lane 71758: the 4 s echo went with lane 71734 R6 (sync-interval.ts); one refresh per song.
  it("normal: at once, even right after another refresh, and no echo (71734 R6)", () => {
    noteSyncReply({ intervalMs: SYNC_INTERVAL_MS.normal });
    const { runs } = harness(10 * SEC);
    expect(runs).toEqual([0]);
    vi.advanceTimersByTime(4 * SEC);
    expect(runs).toEqual([0]);
    vi.advanceTimersByTime(30 * MIN);
    expect(runs).toEqual([0]);
  });

  for (const mode of ["economy", "freeze"] as const) {
    it(`${mode}: a change 1 minute after a refresh waits for the interval's end, and no echo follows (71734 R6)`, () => {
      noteSyncReply({ intervalMs: SYNC_INTERVAL_MS[mode] });
      const { runs } = harness(1 * MIN);
      expect(runs).toEqual([]);
      vi.advanceTimersByTime(4 * SEC);
      expect(runs).toEqual([]);
      vi.advanceTimersByTime(4 * MIN - 4 * SEC);
      expect(runs).toEqual([4 * MIN]);
      vi.advanceTimersByTime(5 * MIN);
      expect(runs).toEqual([4 * MIN]);
      vi.advanceTimersByTime(30 * MIN);
      expect(runs).toEqual([4 * MIN]);
    });

    it(`${mode}: a change past the interval runs at once, with no echo (71734 R6)`, () => {
      noteSyncReply({ intervalMs: SYNC_INTERVAL_MS[mode] });
      const { runs } = harness(6 * MIN);
      expect(runs).toEqual([0]);
      vi.advanceTimersByTime(4 * SEC);
      expect(runs).toEqual([0]);
      vi.advanceTimersByTime(5 * MIN - 4 * SEC);
      expect(runs).toEqual([0]);
    });
  }

  it("economy: the next song change cancels a deferred refresh; at most one refresh per interval", () => {
    noteSyncReply({ intervalMs: SYNC_INTERVAL_MS.economy });
    let last = Date.now() - 1 * MIN;
    const runs: number[] = [];
    const t0 = Date.now();
    const run = () => {
      runs.push(Date.now() - t0);
      last = Date.now();
    };
    // Songs of 3.5 minutes for an hour: 18 changes, each cancelling the last one's schedule.
    let cancel = trackChangeRefresh(run, () => last, () => true);
    for (let i = 0; i < 17; i++) {
      vi.advanceTimersByTime(3.5 * MIN);
      cancel();
      cancel = trackChangeRefresh(run, () => last, () => true);
    }
    vi.advanceTimersByTime(60 * MIN - 17 * 3.5 * MIN);
    cancel();
    for (let i = 1; i < runs.length; i++) expect(runs[i] - runs[i - 1]).toBeGreaterThanOrEqual(5 * MIN);
    expect(runs.length).toBeLessThanOrEqual(12);
    expect(runs.length).toBeGreaterThanOrEqual(11);
  });

  it("freeze: a deferred refresh that comes due on a hidden tab is dropped (the return to the tab catches up)", () => {
    noteSyncReply({ intervalMs: SYNC_INTERVAL_MS.freeze });
    let shown = true;
    const { runs } = harness(1 * MIN, () => shown);
    shown = false;
    vi.advanceTimersByTime(30 * MIN);
    expect(runs).toEqual([]);
  });

  it("a mode that returns to normal while a refresh waits lets it run when it comes due", () => {
    noteSyncReply({ intervalMs: SYNC_INTERVAL_MS.economy });
    const { runs } = harness(1 * MIN);
    noteSyncReply({ intervalMs: SYNC_INTERVAL_MS.normal });
    vi.advanceTimersByTime(4 * MIN);
    expect(runs).toEqual([4 * MIN]);
    vi.advanceTimersByTime(4 * SEC);
    expect(runs).toEqual([4 * MIN]);
  });
});
