// Lane 72722 (Rem's call Q4 A, Dec 23, 2026; queue 70120-3, 70120-2, 70144-1): in economy and
// freeze the now-playing bar still notices a stop, and a background tab keeps a slow check.
//
// 70120-3: the confirming re-ask of a lone empty answer was a "skipped" outcome that planNextPoll
// floored at 30 or 60 s, past EMPTY_STALE_MS (5 s), so every empty answer was held as a new first
// one and a stopped song stayed on the bar for good. The re-ask now carries `confirm`, one check
// under the floor.
// 70120-2: a hidden leader whose end-of-song burst gave up scheduled nothing (delay null) and
// polled no later song. A hidden playing tab now keeps HIDDEN_STEADY_MS.
// 70144-1: Home's handoff ruled a finished song "stale" when the last playing look was over
// HANDOFF_STALE_MS (60 s) old, which freeze's 60 s floor always made it.
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { HANDOFF_STALE_MS, judgeHandoff } from "@/lib/handoff";
import { NOW_PLAYING_MIN_POLL_MS } from "@/lib/budget/modes";
import * as poll from "@/lib/now-playing-poll";
import {
  BURST_MAX,
  INITIAL_POLL_STATE,
  NO_SCREEN_MEMORY,
  planNextPoll,
  screenAnswer,
  type PolledPlaying,
  type PollOutcome,
  type PollState,
} from "@/lib/now-playing-poll";

const song = (id: string, progressMs: number, durationMs = 200_000): PolledPlaying => ({
  track: { id },
  isPlaying: true,
  progressMs,
  durationMs,
});

describe("72722 Q4: a stop is confirmed under the floor (70120-3)", () => {
  for (const mode of ["economy", "freeze"] as const) {
    it(`${mode}: the song that stopped leaves the bar within one floor period`, () => {
      const floor = NOW_PLAYING_MIN_POLL_MS[mode];
      // The provider's pollOnce, composed as now-playing-context.tsx does: Spotify answers empty
      // from t = 0 on; a held empty answer is re-asked with `confirm`.
      let shown: PolledPlaying = song("a", 100_000);
      let mem = NO_SCREEN_MEMORY;
      let state: PollState = { ...INITIAL_POLL_STATE, floorMs: floor };
      let now = 0;
      let polls = 0;
      while (shown && now < 10 * 60_000) {
        polls++;
        const s = screenAnswer(shown, null, now, mem);
        mem = s.mem;
        let outcome: PollOutcome;
        if (s.action === "hold") outcome = { kind: "skipped", retryInMs: s.retryInMs, confirm: true };
        else {
          shown = null;
          outcome = { kind: "ok", playing: null, minPollMs: floor };
        }
        const next = planNextPoll(state, outcome, true);
        state = next.state;
        if (shown) now += next.delay ?? Infinity;
      }
      expect(shown).toBeNull();
      expect(now).toBeLessThan(1_000);
      expect(polls).toBe(2); // one extra check, not a run of them
    });
  }

  it("the floor still holds every other skip (an in-app action's window)", () => {
    const s = { ...INITIAL_POLL_STATE, floorMs: 30_000 };
    expect(planNextPoll(s, { kind: "skipped", retryInMs: 100 }, true).delay).toBe(30_000);
    expect(planNextPoll(s, { kind: "skipped", retryInMs: 600, confirm: true }, true).delay).toBe(600);
  });

  it("the provider marks the empty answer's re-ask, and only it, as the confirming check", () => {
    const src = fs.readFileSync(path.resolve(__dirname, "../src/components/now-playing-context.tsx"), "utf8");
    // Lane 72729: after a replayed answer the re-ask waits for the memo to lapse (retryInMs); lane
    // 72731 moved that wait into screenAnswer.
    expect(src).toMatch(/screened\.action === "hold"\)[\s\S]{0,700}?\{ kind: "skipped", retryInMs: screened\.retryInMs, confirm: true \}/);
    expect(src.match(/confirm: true/g)).toHaveLength(1);
  });
});

describe("72722 Q4: a background tab keeps a slow check (70120-2)", () => {
  const steady = (poll as unknown as { HIDDEN_STEADY_MS?: number }).HIDDEN_STEADY_MS;

  it("a hidden playing tab whose burst gave up still polls, slowly", () => {
    expect(steady).toBeGreaterThan(poll.STEADY_MS);
    // Spotify stuck on the old song at its end: the boundary poll, the burst, then the fallback.
    let state: PollState = INITIAL_POLL_STATE;
    const delays: (number | null)[] = [];
    for (let i = 0; i < BURST_MAX + 3; i++) {
      const next = planNextPoll(state, { kind: "ok", playing: song("a", i === 0 ? 190_000 : 199_500) }, false);
      delays.push(next.delay);
      state = next.state;
    }
    expect(delays.slice(BURST_MAX + 1)).toEqual([steady, steady]);
  });

  it("mid-song, hidden: the next poll is the slow check or the song's end, whichever is first", () => {
    expect(planNextPoll(INITIAL_POLL_STATE, { kind: "ok", playing: song("a", 10_000) }, false).delay).toBe(steady);
    expect(planNextPoll(INITIAL_POLL_STATE, { kind: "ok", playing: song("a", 190_000) }, false).delay).toBe(10_300);
  });

  it("hidden, paused or idle: still no poll (unchanged)", () => {
    expect(planNextPoll(INITIAL_POLL_STATE, { kind: "ok", playing: null }, false).delay).toBeNull();
    expect(planNextPoll(INITIAL_POLL_STATE, { kind: "ok", playing: { track: { id: "a" }, isPlaying: false, progressMs: 1, durationMs: 200_000 } }, false).delay).toBeNull();
  });
});

describe("72722 Q4: Home's handoff survives the slow modes' spacing (70144-1)", () => {
  it("the stale bound covers freeze's floor and the hidden check, plus a round trip", () => {
    const spacing = Math.max(NOW_PLAYING_MIN_POLL_MS.freeze, (poll as unknown as { HIDDEN_STEADY_MS: number }).HIDDEN_STEADY_MS);
    expect(HANDOFF_STALE_MS).toBeGreaterThanOrEqual(spacing + 20_000);
  });

  it("freeze: a 200 s song last seen playing one floor period (plus 2 s) before its end commits", () => {
    const T = 1_000_000;
    const obs = {
      id: "a",
      startAt: T - 200_000,
      seenAt: T - NOW_PLAYING_MIN_POLL_MS.freeze - 2_000,
      sawPlaying: true,
      durationMs: 200_000,
    };
    expect(judgeHandoff(obs, T, T, true)).toBe("commit");
    // A tab that slept for minutes is still the sync's business.
    expect(judgeHandoff({ ...obs, seenAt: T - 10 * 60_000 }, T, T, true)).toBe("stale");
  });
});
