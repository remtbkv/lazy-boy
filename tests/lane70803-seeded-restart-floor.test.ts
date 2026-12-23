// Lane 70803, finding 70803-4 (red at main 55cd4246). planNextPoll's delay is "never under the
// server's floor" (src/lib/now-playing-poll.ts:60-63), and a reply without minPollMs keeps the
// last floor (:41-42). PollLoop.start resets its state to INITIAL_POLL_STATE (:239), floor
// included, so a tab that loses and regains the lead with a fresh seed schedules its next poll
// from the seed with no floor: in economy (30 s) it polls 6 s after the seed.
// Real: PollLoop and planNextPoll. Stubbed: the poll (a song mid-track, economy's 30 s floor).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PollLoop, type PolledPlaying, type PollOutcome } from "@/lib/now-playing-poll";

const song: PolledPlaying = { track: { id: "a" }, isPlaying: true, progressMs: 10_000, durationMs: 400_000 };

function economy() {
  const sent: number[] = [];
  const loop = new PollLoop(async (): Promise<PollOutcome> => {
    sent.push(Date.now());
    return { kind: "ok", playing: song, minPollMs: 30_000 };
  }, () => true);
  return { loop, sent };
}

beforeEach(() => {
  vi.useFakeTimers({ now: 0 });
});
afterEach(() => {
  vi.useRealTimers();
});

describe("70803-4: a seeded restart keeps the floor this tab was given", () => {
  it("losing and regaining the lead 1 s after a reply: the next poll is not before the 30 s floor", async () => {
    const { loop, sent } = economy();
    loop.start();
    await vi.advanceTimersByTimeAsync(1_000);
    loop.stop();
    loop.start({ playing: song, at: Date.now() });
    await vi.advanceTimersByTimeAsync(40_000);
    loop.stop();
    console.log(`[70803-4] sent ${sent.join(",")}`);
    expect(sent[1]).toBeGreaterThanOrEqual(30_000);
  });

  it("control: without the restart the floor holds", async () => {
    const { loop, sent } = economy();
    loop.start();
    await vi.advanceTimersByTimeAsync(40_000);
    loop.stop();
    expect(sent).toEqual([0, 30_000]);
  });
});
