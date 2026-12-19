// Lane 70142, finding 8593-1 (ported from lane 8593's lane8593-1-seed-timer-before-landing.test.ts).
// PollLoop is "One timer, at most one request in flight" (src/lib/now-playing-poll.ts). 02f718b
// (lane 8587) made run() clear a pending timer when the request from before a stop LANDS. If
// start(seed)'s timer comes due BEFORE that landing (a seed close to POLL_MS old, a song near its
// end, a slow answer), its callback called run() while the old request was still out: two requests
// in flight. Both timer callbacks now defer to a request already out, as kick() does: one more poll
// right after it lands.
// Real: PollLoop and planNextPoll. Stubbed: the poll (3 s round trip, a song mid-track).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PollLoop, STEADY_MS, type PolledPlaying, type PollOutcome } from "@/lib/now-playing-poll";

const song: PolledPlaying = { track: { id: "a" }, isPlaying: true, progressMs: 10_000, durationMs: 400_000 };

/** A loop whose poll takes `rttMs` and answers the song, with what it sent and how many were out. */
function counted(rttMs = 3000) {
  const sent: number[] = [];
  let inFlight = 0;
  const seen = { maxInFlight: 0 };
  const loop = new PollLoop(async (): Promise<PollOutcome> => {
    sent.push(Date.now());
    inFlight++;
    seen.maxInFlight = Math.max(seen.maxInFlight, inFlight);
    await new Promise((r) => setTimeout(r, rttMs));
    inFlight--;
    return { kind: "ok", playing: song };
  }, () => true);
  return { loop, sent, seen };
}

beforeEach(() => {
  vi.useFakeTimers({ now: 0 });
});
afterEach(() => {
  vi.useRealTimers();
});

describe("8593-1: a seeded restart whose timer comes due before the old request lands", () => {
  it("keeps one request in flight and polls once more right after the landing", async () => {
    const { loop, sent, seen } = counted();
    loop.start(); // poll at 0, lands at 3000
    await vi.advanceTimersByTimeAsync(100);
    loop.stop(); // another tab took the lead
    await vi.advanceTimersByTimeAsync(100);
    // This tab gets the lead back with the other leader's broadcast, 500 ms short of STEADY_MS old (14.5 s
    // from Phase 4a, 5.5 s before it): the seeded timer
    // is due in 500 ms, at 700, while the request sent at 0 is out until 3000.
    loop.start({ playing: song, at: Date.now() - (STEADY_MS - 500) });
    await vi.advanceTimersByTimeAsync(30_000);
    const during = sent.length;
    loop.stop();
    await vi.advanceTimersByTimeAsync(30_000);
    console.log(`[70142] max in flight ${seen.maxInFlight}; sent ${sent.join(",")}`);
    expect(seen.maxInFlight).toBe(1);
    // The timer due at 700 becomes the poll at the landing (3000), then one per STEADY_MS after
    // each landing.
    expect(sent).toEqual([0, 3000, 21000]);
    expect(sent.length - during).toBe(0);
  });

  // Control: the same restart with a fresh seed (timer due at 15200, after the landing at 3000)
  // keeps one request in flight and one chain. 02f718b's clear in run() holds this; the fix must
  // leave it green.
  it("control: a fresh seed keeps one request in flight and one chain", async () => {
    const { loop, sent, seen } = counted();
    loop.start();
    await vi.advanceTimersByTimeAsync(100);
    loop.stop();
    await vi.advanceTimersByTimeAsync(100);
    loop.start({ playing: song, at: Date.now() });
    await vi.advanceTimersByTimeAsync(30_000);
    loop.stop();
    expect(seen.maxInFlight).toBe(1);
    // The landing at 3000 replaces the seeded timer: 18000, then 36000 past the window.
    expect(sent).toEqual([0, 18000]);
  });
});
