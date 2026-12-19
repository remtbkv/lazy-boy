// Lane 70150, finding 70143-2 (ported from lane 70143's lane70143-2-seed-timer-outlives-again.test.ts).
// PollLoop is "One timer, at most one request in flight" (src/lib/now-playing-poll.ts). After
// stop(), start(seed) and a kick() all land while the request from before the stop is out, the
// landing's `again` branch ran the kicked poll without clearing start(seed)'s pending timer. That
// timer fired during the kicked poll, deferred (7700e62) and bought one more poll right as the
// kicked one landed: one wasted /api/now-playing call (one Spotify player call, one Vercel
// invocation). The again branch now clears the timer before its run(), as kick() does.
// Real: PollLoop and planNextPoll. Stubbed: the poll (3 s round trip, a song mid-track).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PollLoop, type PolledPlaying, type PollOutcome } from "@/lib/now-playing-poll";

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

describe("70143-2: the landing's again branch clears start(seed)'s pending timer", () => {
  it("a kick during a seeded restart polls once at the landing, then steady", async () => {
    const { loop, sent, seen } = counted();
    loop.start(); // poll at 0, lands at 3000
    await vi.advanceTimersByTimeAsync(100);
    loop.stop(); // another tab took the lead
    await vi.advanceTimersByTimeAsync(100);
    // This tab gets the lead back with a broadcast 1 s old: the seeded timer is due at 14200 (15 s
    // STEADY_MS from Phase 4a),
    // after the landing at 3000.
    loop.start({ playing: song, at: Date.now() - 1000 });
    await vi.advanceTimersByTimeAsync(100);
    loop.kick(); // an in-app player action at 300: deferred to the landing at 3000
    await vi.advanceTimersByTimeAsync(30_000);
    loop.stop();
    console.log(`[70150] max in flight ${seen.maxInFlight}; sent ${sent.join(",")}`);
    expect(seen.maxInFlight).toBe(1);
    // The kicked poll at 3000 lands at 6000; each next poll is one STEADY_MS after a landing (21000,
    // then 39000 past the window).
    expect(sent).toEqual([0, 3000, 21000]);
  });

  // Control: the same kick without the stop and seeded restart. kick() defers to the request out
  // and the again branch runs it at the landing; the fix must leave this green.
  it("control: the same kick without a stop and seeded restart", async () => {
    const { loop, sent, seen } = counted();
    loop.start();
    await vi.advanceTimersByTimeAsync(300);
    loop.kick();
    await vi.advanceTimersByTimeAsync(30_000);
    loop.stop();
    expect(seen.maxInFlight).toBe(1);
    expect(sent).toEqual([0, 3000, 21000]);
  });
});
