// Lane 71753, row R6 of lane 71734's table, the open tab's timer: /api/sync's timer post does
// nothing while the cron's ticks run (it answers `reason: "cron"`), yet SyncLoop posted it every
// 2 minutes, 90 times in 3 visible hours. The reply now carries `timerMs`, 10 minutes while ticks
// run, and SyncLoop waits that long for its next timer post; when no tick has run in 5 minutes
// the post runs the step and the reply goes back to the interval. SyncLoop is real, with fake
// timers; the server is the route's rule (open-app-sync.test.ts holds the route's own reply).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_SYNC_INTERVAL_MS, SyncLoop, TAB_TIMER_WHILE_CRON_MS, type SyncKind } from "@/lib/budget/sync-interval";

const MIN = 60_000;
const TAB_TAKES_OVER_MS = 5 * MIN; // sync/tick.ts runOpenApp
const T0 = Date.parse("2026-12-19T12:00:00Z");

type Post = { at: number; kind: SyncKind; ran: boolean };

/** /api/sync as the route answers it in normal mode: a load always runs; a timer runs only when
 *  `tick_at` is 5 minutes old; `timerMs` is 10 minutes after a "cron" answer. `withTimerMs`
 *  false is a deployment from before R6. */
function server(tickAt: () => number, withTimerMs = true) {
  const posts: Post[] = [];
  const post = async (kind: SyncKind) => {
    const now = Date.now();
    const cron = kind === "timer" && now - tickAt() < TAB_TAKES_OVER_MS;
    posts.push({ at: now - T0, kind, ran: !cron });
    const intervalMs = DEFAULT_SYNC_INTERVAL_MS;
    const r = cron ? { ok: true, ran: false, reason: "cron", intervalMs } : { ok: true, ran: true, intervalMs };
    return withTimerMs ? { ...r, timerMs: cron ? Math.max(intervalMs, TAB_TIMER_WHILE_CRON_MS) : intervalMs } : r;
  };
  return { posts, post };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(T0);
});
afterEach(() => {
  vi.useRealTimers();
});

describe("R6: the open tab's timer while the cron's ticks run", () => {
  it("3 visible hours with ticks running make 18 timer posts, not 90", async () => {
    const s = server(() => Date.now() - 30_000); // a tick 30 s ago, always
    const loop = new SyncLoop(s.post, () => true);
    loop.start();
    await vi.advanceTimersByTimeAsync(180 * MIN);
    loop.stop();
    const timers = s.posts.filter((p) => p.kind === "timer");
    expect(timers.length).toBe(18);
    expect(timers.every((p) => !p.ran)).toBe(true);
    // The load, then the first timer at 2 minutes, then one every 10.
    expect(s.posts.slice(0, 3).map((p) => p.at)).toEqual([0, 2 * MIN, 12 * MIN]);
  });

  it("(control) a reply without timerMs, from an older deployment, keeps the 2-minute timer: 90 posts", async () => {
    const s = server(() => Date.now() - 30_000, false);
    const loop = new SyncLoop(s.post, () => true);
    loop.start();
    await vi.advanceTimersByTimeAsync(180 * MIN);
    loop.stop();
    expect(s.posts.filter((p) => p.kind === "timer").length).toBe(90);
  });

  it("with both pingers stopped, the tab's step runs within 15 minutes of the last tick, then every 2", async () => {
    let lastTick = T0;
    const s = server(() => lastTick);
    const loop = new SyncLoop(s.post, () => true);
    loop.start();
    // Ticks every minute for the first hour, then none.
    for (let m = 1; m <= 60; m++) {
      await vi.advanceTimersByTimeAsync(MIN);
      lastTick = Date.now();
    }
    const stoppedAt = Date.now() - T0;
    await vi.advanceTimersByTimeAsync(60 * MIN);
    loop.stop();
    const ran = s.posts.filter((p) => p.kind === "timer" && p.ran);
    expect(ran.length).toBeGreaterThan(0);
    expect(ran[0].at - stoppedAt).toBeLessThanOrEqual(15 * MIN);
    expect(ran[0].at - stoppedAt).toBeGreaterThanOrEqual(TAB_TAKES_OVER_MS);
    // Standing in for the cron, the tab keeps the 2-minute cadence.
    expect(ran[1].at - ran[0].at).toBe(2 * MIN);
  });

  it("a return to the tab still syncs at once, whatever the timer's delay", async () => {
    const s = server(() => Date.now() - 30_000);
    let visible = true;
    const loop = new SyncLoop(s.post, () => visible);
    loop.start();
    await vi.advanceTimersByTimeAsync(3 * MIN); // the load, the 2-minute timer ("cron")
    visible = false;
    await vi.advanceTimersByTimeAsync(4 * MIN);
    visible = true;
    loop.focus();
    await vi.advanceTimersByTimeAsync(0);
    loop.stop();
    expect(s.posts.map((p) => [p.at, p.kind])).toEqual([
      [0, "load"],
      [2 * MIN, "timer"],
      [7 * MIN, "load"],
    ]);
  });
});
