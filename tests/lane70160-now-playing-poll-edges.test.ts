// Lane 70160, hand mutants over src/lib/now-playing-poll.ts: known answers for the edges the
// existing suites leave open, each one a one-line mutant that survived them. Pure planNextPoll
// and screenAnswer calls, and PollLoop on fake timers with a scripted poll (no network), in the
// style of tests/now-playing-poll.test.ts. Landed by lane 70283 (finding 70160-2).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  BOUNDARY_SLACK_MS,
  BURST_GAP_MS,
  BURST_MAX,
  END_MARGIN_MS,
  INITIAL_POLL_STATE,
  NO_SCREEN_MEMORY,
  planNextPoll,
  PollLoop,
  screenAnswer,
  STEADY_MS,
  type PolledPlaying,
  type PollOutcome,
  HIDDEN_STEADY_MS,
} from "@/lib/now-playing-poll";

const playing = (id: string, progressMs: number, durationMs: number, isPlaying = true): PolledPlaying => ({
  track: { id },
  isPlaying,
  progressMs,
  durationMs,
});
const ok = (p: PolledPlaying): PollOutcome => ({ kind: "ok", playing: p });

beforeEach(() => {
  vi.useFakeTimers({ now: 0 });
});
afterEach(() => {
  vi.useRealTimers();
});

describe("planNextPoll edges", () => {
  it("a song first seen with under 1.5 s left gets its end poll, not the steady wait", () => {
    // A new leader, a reload or a page opened in a song's last second: no boundary is armed yet.
    const r = planNextPoll(INITIAL_POLL_STATE, ok(playing("a", 199_000, 200_000)), true);
    expect(r.delay).toBe(1000 + END_MARGIN_MS);
    expect(r.state).toEqual({ failures: 0, boundaryOf: "a", burstLeft: BURST_MAX });
  });

  it("a playing item with no duration polls at the steady cadence (hidden: the slow check, lane 72722)", () => {
    const r = planNextPoll(INITIAL_POLL_STATE, ok(playing("ep", 5_000, 0)), true);
    expect(r.delay).toBe(STEADY_MS);
    expect(r.state.boundaryOf).toBeNull();
    expect(planNextPoll(INITIAL_POLL_STATE, ok(playing("ep", 5_000, 0)), false).delay).toBe(HIDDEN_STEADY_MS);
  });

  it("progress reported past the duration counts as 0 left: the end poll is the margin", () => {
    expect(planNextPoll(INITIAL_POLL_STATE, ok(playing("a", 202_000, 200_000)), true).delay).toBe(END_MARGIN_MS);
  });

  it("exactly BOUNDARY_SLACK_MS left on the armed song is 'still at the end': a burst", () => {
    const s = { failures: 0, boundaryOf: "a", burstLeft: BURST_MAX };
    const r = planNextPoll(s, ok(playing("a", 200_000 - BOUNDARY_SLACK_MS, 200_000)), true);
    expect(r.delay).toBe(BURST_GAP_MS);
  });

  it("an end exactly one steady gap away is armed as the boundary", () => {
    const r = planNextPoll(INITIAL_POLL_STATE, ok(playing("a", 200_000 - (STEADY_MS - END_MARGIN_MS), 200_000)), true);
    expect(r.delay).toBe(STEADY_MS);
    expect(r.state.boundaryOf).toBe("a");
  });

  it("hidden, a very long item is looked at every HIDDEN_STEADY_MS (lane 72722; every 20 min before)", () => {
    const r = planNextPoll(INITIAL_POLL_STATE, ok(playing("mix", 0, 3 * 3600_000)), false);
    expect(r.delay).toBe(HIDDEN_STEADY_MS);
  });
});

describe("screenAnswer edges", () => {
  it("a return to a song with no duration is a real change, not a flip-back", () => {
    const toB = screenAnswer(playing("A", 199_000, 200_000), playing("B", 400, 200_000), 1_000_000, NO_SCREEN_MEMORY);
    expect(screenAnswer(playing("B", 400, 200_000), playing("A", 0, 0), 1_001_000, toB.mem).action).toBe("apply");
  });
});

describe("PollLoop edges", () => {
  function counting(ms = 1000) {
    const sent: number[] = [];
    let inFlight = 0;
    let maxInFlight = 0;
    const poll = async (): Promise<PollOutcome> => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      sent.push(Date.now());
      await new Promise((r) => setTimeout(r, ms));
      inFlight--;
      return ok(playing("a", 10_000, 200_000));
    };
    return { sent, poll, max: () => maxInFlight };
  }

  it("wake() while a request is out adds no request (its answer is fresh enough)", async () => {
    const c = counting();
    const loop = new PollLoop(c.poll, () => true);
    loop.start();
    await vi.advanceTimersByTimeAsync(100);
    loop.wake();
    await vi.advanceTimersByTimeAsync(16_500); // STEADY_MS is 15 s from Phase 4a (6 s before)
    loop.stop();
    expect(c.sent).toEqual([0, 16_000]);
  });

  it("a kick queued before a stop does not fire after a seeded restart", async () => {
    const c = counting();
    const loop = new PollLoop(c.poll, () => true);
    loop.start();
    await vi.advanceTimersByTimeAsync(100);
    loop.kick(); // queued behind the request out
    loop.stop(); // leadership moves away...
    loop.start({ playing: playing("a", 10_000, 200_000), at: Date.now() }); // ...and back, seeded
    await vi.advanceTimersByTimeAsync(5_000);
    loop.stop();
    // The request out lands at 1 s and its schedule replaces the seed's: the next poll is at 16 s,
    // nothing at 1 s.
    expect(c.sent).toEqual([0]);
  });

  it("a seeded start counts the seed's age: a 4 s old state polls 11 s later (15 s STEADY_MS)", async () => {
    vi.setSystemTime(10_000);
    const c = counting(10);
    const loop = new PollLoop(c.poll, () => true);
    loop.start({ playing: playing("a", 10_000, 200_000), at: Date.now() - 4_000 });
    await vi.advanceTimersByTimeAsync(11_100);
    loop.stop();
    expect(c.sent).toEqual([21_000]);
  });

  it("start() on a running loop starts no second chain", async () => {
    const c = counting(10);
    const control = counting(10);
    const loop = new PollLoop(c.poll, () => true);
    const plain = new PollLoop(control.poll, () => true);
    loop.start();
    plain.start();
    await vi.advanceTimersByTimeAsync(3_000);
    loop.start({ playing: playing("a", 10_000, 200_000), at: Date.now() });
    await vi.advanceTimersByTimeAsync(57_000);
    loop.stop();
    plain.stop();
    expect(control.sent.length).toBeGreaterThanOrEqual(4); // one per 15 s STEADY_MS + 10 ms
    expect(c.sent).toEqual(control.sent);
  });

  it("kick() on a stopped loop sends nothing", async () => {
    const c = counting(10);
    const loop = new PollLoop(c.poll, () => true);
    loop.kick();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(c.sent).toEqual([]);
  });
});
