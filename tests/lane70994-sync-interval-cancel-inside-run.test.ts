// Lane 70994, finding 70965-1 (found by lane 70965's seeded simulation, seeds 70965001-70965003,
// shrunk to 3 events; seed 70965003's shrunk case is this one): trackChangeRefresh "Returns the
// cancel" (sync-interval.ts:33), but a cancel called from inside `run` on a waited refresh did not
// stop the echo, because `then?.()` (sync-interval.ts:48 at 85b2eda0) armed the 4 s echo after
// `run` returned and the cancel cleared only the timer that had just fired. The echo then waited
// out the interval and ran one interval after the cancel. The fix: the cancel sets a flag that
// `run`'s caller reads before arming the echo. Fake timers; `run` is a stub.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SYNC_INTERVAL_MS } from "@/lib/budget/modes";
import { noteSyncReply, trackChangeRefresh } from "@/lib/budget/sync-interval";

const MIN = 60_000;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-12-15T15:00:00Z"));
  noteSyncReply({ intervalMs: SYNC_INTERVAL_MS.normal });
});
afterEach(() => {
  noteSyncReply({ intervalMs: SYNC_INTERVAL_MS.normal });
  vi.useRealTimers();
});

/** Economy; song 1 refreshes at once; song 2 comes at once, the caller cancels song 1's refresh,
 *  and song 2's refresh waits the interval. `cancelAt` says when song 2's cancel is called. */
function scenario(cancelAt: "inside-run" | "after-run") {
  noteSyncReply({ intervalMs: SYNC_INTERVAL_MS.economy });
  const t0 = Date.now();
  let lastAt = 0;
  const at: number[] = [];
  const c1 = trackChangeRefresh(
    () => {
      lastAt = Date.now();
      at.push(Date.now() - t0);
    },
    () => lastAt,
    () => true,
  );
  c1();
  let cancelled = false;
  // Song 2's refresh waits the interval, so `run` (and its call of c2) comes after c2 is set.
  const c2: () => void = trackChangeRefresh(
    () => {
      lastAt = Date.now();
      at.push(Date.now() - t0);
      if (cancelAt === "inside-run" && !cancelled) {
        cancelled = true;
        c2();
      }
    },
    () => lastAt,
    () => true,
  );
  return { at, cancel: () => c2() };
}

describe("70965-1: trackChangeRefresh's cancel", () => {
  it("a cancel called from inside run (the waited refresh) stops the echo", () => {
    const { at } = scenario("inside-run");
    vi.advanceTimersByTime(30 * MIN);
    // At 2dfae6b2: [0, 300000, 600000], the echo running one interval after the cancel.
    expect(at).toEqual([0, 5 * MIN]);
  });

  it("a cancel called from inside run leaves no timer armed", () => {
    // Lane 70994's mutant that checks the flag before run() instead of after it arms the echo's
    // timer anyway; that timer later skips its run, so only the timer count tells it apart.
    scenario("inside-run");
    vi.advanceTimersByTime(5 * MIN);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("control: a cancel called after the waited refresh stops the echo", () => {
    const { at, cancel } = scenario("after-run");
    vi.advanceTimersByTime(5 * MIN + 1);
    cancel();
    vi.advanceTimersByTime(30 * MIN);
    expect(at).toEqual([0, 5 * MIN]);
  });
});

describe("characterization for Rem (green at 2dfae6b2, not a finding): the normal-mode echo on a hidden tab", () => {
  // Lane 71758: the echo went with lane 71734 R6 (sync-interval.ts); one refresh, nothing after.
  it("normal: a tab hidden within 4 s of a song change runs nothing more, since there is no echo (71734 R6)", () => {
    const t0 = Date.now();
    let visible = true;
    let lastAt = 0;
    const at: Array<[number, boolean]> = [];
    trackChangeRefresh(
      () => {
        lastAt = Date.now();
        at.push([Date.now() - t0, visible]);
      },
      () => lastAt,
      () => visible,
    );
    vi.advanceTimersByTime(1000);
    visible = false;
    vi.advanceTimersByTime(10_000);
    expect(at).toEqual([[0, true]]);
  });

  it("economy: the same echo, come due on a hidden tab, is dropped", () => {
    noteSyncReply({ intervalMs: SYNC_INTERVAL_MS.economy });
    const t0 = Date.now();
    let visible = true;
    let lastAt = 0;
    const at: Array<[number, boolean]> = [];
    trackChangeRefresh(
      () => {
        lastAt = Date.now();
        at.push([Date.now() - t0, visible]);
      },
      () => lastAt,
      () => visible,
    );
    vi.advanceTimersByTime(1000);
    visible = false;
    vi.advanceTimersByTime(30 * MIN);
    expect(at).toEqual([[0, true]]);
  });
});
