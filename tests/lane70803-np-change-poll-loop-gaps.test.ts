// Lane 70803: hand mutants over src/lib/np-change.ts and src/lib/now-playing-poll.ts after the
// Dec 10 commits (02f718b, 53aa06e, 7700e62, a3d8c4f, f2d4b33). Each case passes at main 55cd4246
// and fails on the mutant named beside it (lane folder REPORT.md, mutants B01, B02, A12).
// Real: npChange, PollLoop, planNextPoll. Stubbed: the poll.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { npChange } from "@/lib/np-change";
import { PAUSED_MS, PollLoop, type PolledPlaying, type PollOutcome } from "@/lib/now-playing-poll";

const T = 1_000_000;
const song = (id: string, progressMs: number, isPlaying = true) => ({
  track: { id },
  isPlaying,
  progressMs,
  durationMs: 200_000,
});
const base = { shown: song("A", 100_000), shownAt: T - 6_000, sentAt: T, receivedAt: T + 300, renderedAt: T + 330, inAppAt: null };

describe("70803-1: np-change files a paused new song as paused even right after an in-app play (B01)", () => {
  it("2 s after an in-app play, a different song answered paused is kind=paused, not in-app", () => {
    const c = npChange({ ...base, inAppAt: T - 1_700, next: song("B", 1_000, false) });
    expect(c?.kind).toBe("paused");
  });

  it("control: the same answer playing is in-app", () => {
    const c = npChange({ ...base, inAppAt: T - 1_700, next: song("B", 1_000) });
    expect(c?.kind).toBe("in-app");
  });
});

describe("70803-2: with nothing shown there is no old song, so lagHint is 0 (B02)", () => {
  it("an empty bar applied 13.7 s into B: lag 0, not the 13.7 s B ran before the empty was applied", () => {
    // B began at T − 19,700; the empty answer was applied at T − 6,000.
    const c = npChange({ ...base, shown: null, next: song("B", 20_000) });
    expect(c?.kind).toBe("start");
    expect(c?.lagHint).toBe(0);
  });

  it("control: with A shown, the same timing gives a lag", () => {
    const c = npChange({ ...base, next: song("B", 20_000) });
    expect(c?.lagHint).toBe(13_700);
  });
});

describe("70803-3: a seeded start with no next poll schedules nothing (A12)", () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: 0 });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  function loopWith(visible: boolean, playing: PolledPlaying) {
    const sent: number[] = [];
    const loop = new PollLoop(async (): Promise<PollOutcome> => {
      sent.push(Date.now());
      return { kind: "ok", playing };
    }, () => visible);
    return { loop, sent };
  }

  it("a hidden tab taking the lead with a fresh paused state polls nothing until kicked", async () => {
    const paused = song("A", 50_000, false);
    const { loop, sent } = loopWith(false, paused);
    loop.start({ playing: paused, at: Date.now() });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(sent).toEqual([]);
    loop.kick();
    await vi.advanceTimersByTimeAsync(0);
    expect(sent).toEqual([60_000]);
    loop.stop();
  });

  it("a hidden tab with nothing playing in its seed polls nothing either", async () => {
    const { loop, sent } = loopWith(false, null);
    loop.start({ playing: null, at: Date.now() });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(sent).toEqual([]);
    loop.stop();
  });

  it("control: a visible tab with the same seed polls at PAUSED_MS less the seed's age", async () => {
    const paused = song("A", 50_000, false);
    const { loop, sent } = loopWith(true, paused);
    loop.start({ playing: paused, at: Date.now() - 2_000 });
    // Past PAUSED_MS, whatever it is (60 s since lane 71750 row 5, pending Rem; 15 s before).
    await vi.advanceTimersByTimeAsync(PAUSED_MS + 5_000);
    expect(sent).toEqual([PAUSED_MS - 2_000]);
    loop.stop();
  });
});
