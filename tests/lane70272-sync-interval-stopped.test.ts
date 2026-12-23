// Lane 70272 (finding 70158-7, ported from lane 70158's sync-interval pin): SyncLoop.stop() with
// a sync out ends the loop for good (sync-interval.ts `if (this.stopped) return;` after the POST).
// SyncOnLoad's effect cleanup (unmount, a uid change, StrictMode's remount) runs stop() and drops
// its visibilitychange listener, so a loop that went on would POST /api/sync every interval from
// a tab nothing can stop. Red on S11 (that line dropped); the controls stay green on it. Fake
// timers; the POST is a stub.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SYNC_INTERVAL_MS } from "@/lib/budget/modes";
import { SyncLoop, noteSyncReply } from "@/lib/budget/sync-interval";

const SEC = 1000;
const MIN = 60 * SEC;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-12-10T10:00:00Z"));
  noteSyncReply({ intervalMs: SYNC_INTERVAL_MS.normal });
});
afterEach(() => {
  vi.useRealTimers();
});

/** A loop whose POST answers 5 s after it is sent; `at` holds each POST's time from t0. */
function loopWith5sPost() {
  const at: number[] = [];
  const t0 = Date.now();
  const loop = new SyncLoop(
    () =>
      new Promise((resolve) => {
        at.push(Date.now() - t0);
        setTimeout(() => resolve({ ok: true, intervalMs: SYNC_INTERVAL_MS.normal }), 5 * SEC);
      }),
    () => true,
  );
  return { loop, at };
}

describe("SyncLoop.stop()", () => {
  it("S11: stop() with a sync out ends the loop: the answer sets no timer", async () => {
    const { loop, at } = loopWith5sPost();
    loop.start(); // POST at 0, answered at 5 s
    await vi.advanceTimersByTimeAsync(1 * SEC);
    loop.stop(); // the layout unmounts while the POST is out
    await vi.advanceTimersByTimeAsync(30 * MIN);
    expect(at).toEqual([0]);
  });

  it("control: a running loop syncs one interval after each answer, and stop() between syncs ends it", async () => {
    const { loop, at } = loopWith5sPost();
    loop.start();
    await vi.advanceTimersByTimeAsync(5 * MIN);
    expect(at).toEqual([0, 5 * SEC + SYNC_INTERVAL_MS.normal, 2 * (5 * SEC + SYNC_INTERVAL_MS.normal)]);
    loop.stop(); // the timer is pending, no POST out
    await vi.advanceTimersByTimeAsync(30 * MIN);
    expect(at).toHaveLength(3);
  });
});
