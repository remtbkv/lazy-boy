// Lane 8587, finding 70120-4 (ported from lane 70120's lane70120-4-restart-in-flight.test.ts).
// PollLoop is "One timer, at most one request in flight" (src/lib/now-playing-poll.ts). The
// provider stops the loop when this tab loses the now-playing lead and starts it with a seed when
// it gets the lead back inside one steady period. If the request from before the stop is still
// out, start(seed) sets a timer and that request's landing in run() set another over it without
// clearing it: two timer chains, the leader polling about twice per STEADY_MS until the next stop,
// two requests out at once, and stop() clearing only the newer timer. run() now clears any pending
// timer before setting its own.
// Real: PollLoop and planNextPoll. Stubbed: the poll (1 s round trip, a song mid-track).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PollLoop, STEADY_MS, type PolledPlaying, type PollOutcome } from "@/lib/now-playing-poll";

const song: PolledPlaying = { track: { id: "a" }, isPlaying: true, progressMs: 10_000, durationMs: 400_000 };

/** A loop whose poll takes `rttMs` and answers the song, with what it sent and how many were out. */
function counted(rttMs = 1000) {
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

describe("70120-4: losing and regaining the lead while a request is out", () => {
  it("leaves one timer chain, one request out, and nothing after stop()", async () => {
    const { loop, sent, seen } = counted();
    loop.start(); // poll at 0, lands at 1000
    await vi.advanceTimersByTimeAsync(100);
    loop.stop(); // another tab stole the lead
    await vi.advanceTimersByTimeAsync(100);
    loop.start({ playing: song, at: Date.now() }); // and this tab took it back, state 0 s old
    await vi.advanceTimersByTimeAsync(60_000 - 200);
    const during = sent.length;
    loop.stop();
    await vi.advanceTimersByTimeAsync(30_000);
    console.log(`[8587] polls by 60 s ${during}, after stop ${sent.length - during}, max in flight ${seen.maxInFlight}; sent ${sent.join(",")}`);
    expect(seen.maxInFlight).toBe(1);
    // One chain: the poll at 0, then one per STEADY_MS from its landing at 1000 (7000, 13000, ...).
    expect(sent).toEqual([0, 7000, 14000, 21000, 28000, 35000, 42000, 49000, 56000]);
    expect(sent.length - during).toBe(0);
  });

  // Control: a stop while the request is out, with no restart, schedules nothing when it lands.
  // run()'s stopped check holds this; the fix must leave it green.
  it("control: a stop with the request out and no restart polls nothing more", async () => {
    const { loop, sent, seen } = counted();
    loop.start();
    await vi.advanceTimersByTimeAsync(100);
    loop.stop();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(sent).toEqual([0]);
    expect(seen.maxInFlight).toBe(1);
    expect(loop.running).toBe(false);
  });

  // Control: an uninterrupted loop runs the same single chain the fixed restart does.
  it("control: an uninterrupted loop polls once per STEADY_MS after each landing", async () => {
    const { loop, sent } = counted();
    loop.start();
    await vi.advanceTimersByTimeAsync(60_000);
    loop.stop();
    expect(sent).toEqual([0, 7000, 14000, 21000, 28000, 35000, 42000, 49000, 56000]);
    expect(STEADY_MS).toBe(6000);
  });
});
