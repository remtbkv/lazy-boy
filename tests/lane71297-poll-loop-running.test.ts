// Finding 71297-2 (lane 71387): src/lib/now-playing-poll.ts:267 `return !this.stopped;`
// PollLoop's `running` reads true while the loop is started. Its one caller,
// src/components/now-playing-context.tsx:406, kicks the loop only when `running` is true, so a
// `running` stuck at false sends the leader's refresh() around the loop.
// Lane 71297's probe (its REPORT.md, M25), setup copied from tests/now-playing-poll.test.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PollLoop, type PolledPlaying, type PollOutcome } from "@/lib/now-playing-poll";

const playing = (id: string, progressMs: number, durationMs: number, isPlaying = true): PolledPlaying => ({
  track: { id },
  isPlaying,
  progressMs,
  durationMs,
});

beforeEach(() => {
  vi.useFakeTimers({ now: 0 });
});
afterEach(() => {
  vi.useRealTimers();
});

describe("PollLoop.running (71297-2)", () => {
  it("is false after construction, true after start, false after stop", async () => {
    let n = 0;
    const loop = new PollLoop(async (): Promise<PollOutcome> => {
      n++;
      return { kind: "ok", playing: playing("a", 50_000, 200_000) };
    }, () => true);
    expect(loop.running).toBe(false);
    loop.start();
    expect(loop.running).toBe(true);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(loop.running).toBe(true);
    loop.stop();
    expect(loop.running).toBe(false);
    expect(n).toBeGreaterThanOrEqual(1);
  });
});
