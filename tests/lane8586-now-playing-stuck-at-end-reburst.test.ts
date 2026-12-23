// Lane 8586, finding 70120-1. Spotify keeps reporting the old song pinned at its end, still
// "playing", for longer than one burst (its state lags the device; a device that dropped off the
// network). now-playing-poll.ts says the burst re-asks "up to BURST_MAX times, then fall[s] back to
// the steady cadence", and docs/NOW_PLAYING_LATENCY.md "happens at most once per track". The
// exhausted burst used to return the calm state (boundaryOf null), so the next answer, the same
// song with nothing left, re-armed the end poll and a fresh burst every ~6 s: 40 polls a minute.
// The control: the same song restarted after that (repeat-one) is a new boundary, and its end
// still gets the end poll, so the kept boundary must not swallow it.
// Real: PollLoop and planNextPoll. Stubbed: the poll (a scripted player, 300 ms round trip).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BURST_MAX, PollLoop, STEADY_MS, type PolledPlaying, type PollOutcome } from "@/lib/now-playing-poll";

const RTT_MS = 300;

beforeEach(() => {
  vi.useFakeTimers({ now: 0 });
});
afterEach(() => {
  vi.useRealTimers();
});

// A poll against a scripted player, sampled when the request leaves; records each send time and answer.
function scriptedLoop(stateAt: (t: number) => PolledPlaying, log: { sentAt: number; p: PolledPlaying }[]) {
  return new PollLoop(async (): Promise<PollOutcome> => {
    const sentAt = Date.now();
    const p = stateAt(sentAt);
    log.push({ sentAt, p });
    await new Promise((r) => setTimeout(r, RTT_MS));
    return { kind: "ok", playing: p };
  }, () => true);
}

const playing = (id: string, progressMs: number, durationMs: number): PolledPlaying => ({
  track: { id },
  isPlaying: true,
  progressMs,
  durationMs,
});

describe("70120-1: a song pinned at its end bursts once, then the steady cadence", () => {
  it("60 s of the old song at its end: one burst, then a poll every STEADY_MS", async () => {
    const log: { sentAt: number; p: PolledPlaying }[] = [];
    const loop = scriptedLoop(() => playing("a", 200_000, 200_000), log);
    loop.start();
    await vi.advanceTimersByTimeAsync(60_000);
    loop.stop();
    const sent = log.map((l) => l.sentAt);
    const gaps = sent.slice(1).map((t, i) => t - sent[i]);
    console.log(`[8586 pinned] ${sent.length} polls in 60 s; gaps ${gaps.join(",")}`);
    // The start poll, the end poll, one burst, then steady: at most 1 + 1 + 6 + 10.
    expect(sent.length).toBeLessThanOrEqual(2 + BURST_MAX + Math.ceil(60_000 / STEADY_MS));
    // After the first burst (the start poll, the end poll and BURST_MAX retries), every gap is steady.
    for (const g of gaps.slice(1 + BURST_MAX)) expect(g).toBeGreaterThanOrEqual(STEADY_MS);
  });

  it("control: the same song restarted after the pinned stretch still gets its end poll", async () => {
    // a pinned at its end until 20 s, then a restarts (10 s long), then b from 30 s.
    const stateAt = (t: number): PolledPlaying =>
      t < 20_000 ? playing("a", 10_000, 10_000) : t < 30_000 ? playing("a", t - 20_000, 10_000) : playing("b", t - 30_000, 200_000);
    const log: { sentAt: number; p: PolledPlaying }[] = [];
    const loop = scriptedLoop(stateAt, log);
    loop.start();
    await vi.advanceTimersByTimeAsync(45_000);
    loop.stop();
    const firstB = log.find((l) => l.p?.track.id === "b");
    console.log(`[8586 control] polls at ${log.map((l) => l.sentAt).join(",")}; first b sent at ${firstB?.sentAt}`);
    // The end poll lands at the restart's end + the reply's round trip + END_MARGIN_MS (30,600);
    // the steady cadence alone would leave the change unseen for up to STEADY_MS.
    expect(firstB).toBeDefined();
    expect(firstB!.sentAt).toBeLessThanOrEqual(30_000 + 1_000);
  });
});
