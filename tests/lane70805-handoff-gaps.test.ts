// Lane 70805: lines of src/lib/handoff.ts that each passed the full suite when broken (hand
// mutants at local main da80f19b). Every case passes at HEAD and fails on its mutant.
import { describe, expect, it } from "vitest";
import { foldHandoff, judgeFinished, type HandoffAnswer, type HandoffTrack } from "@/lib/handoff";

const S = 1_000;
const T = 1_000_000_000;
const song = (id: string, progressMs: number, durationMs = 200 * S, isPlaying = true): HandoffAnswer => ({
  track: { id, title: id, artist: "x", albumImage: null },
  isPlaying,
  progressMs,
  durationMs,
  context: null,
});

/** `sampledAt`: when the provider took the state, if before its receipt (a relayed state). */
type Poll = [at: number, answer: HandoffAnswer, sampledAt?: number];
/** handoff-fold.test.ts's replay, also returning the song left on the bar. */
function replay(polls: Poll[]) {
  let current: HandoffTrack | null = null;
  let lastChangeAt: number | null = null;
  const out: { id: string; verdict: string; ran: number | null }[] = [];
  for (const [at, answer, sampledAt] of polls) {
    const f = foldHandoff(current, answer, at, lastChangeAt, sampledAt);
    current = f.current;
    lastChangeAt = f.lastChangeAt;
    if (f.finished) {
      const { p, endedAt } = f.finished;
      const ran = p.startAt === null ? null : Math.round(Math.min(endedAt - p.startAt, p.durationMs > 0 ? p.durationMs : Infinity) / S);
      out.push({ id: p.id, verdict: judgeFinished(f.finished, at, true), ran });
    }
  }
  return { out, current };
}
function playing(id: string, startAt: number, from: number, to: number, step = 6 * S, durationMs = 200 * S): Poll[] {
  const polls: Poll[] = [];
  for (let t = from; t <= to; t += step) polls.push([t, song(id, t - startAt, durationMs)]);
  return polls;
}

describe("70805-1: the paused-state launder, as polls (handoff.ts:19, :174-178)", () => {
  it("a song paused at 9 PM and swapped at 12:30 AM is stale: paused answers never refresh seenAt", () => {
    // den-home.tsx: "a song paused at 9 PM and swapped at 12:30 AM used to read as 'seen 6s ago'
    // and mint a 3.5-hour-late play (audit 2026-08-19, T1.2)". Paused polls every 15 s.
    const polls: Poll[] = [...playing("A", T, T, T + 90 * S)];
    const swap = T + 3.5 * 3600 * S;
    for (let t = T + 96 * S; t < swap; t += 15 * S) polls.push([t, song("A", 95 * S, 200 * S, false)]);
    const paused = replay(polls).current!;
    expect(paused.seenAt).toBe(T + 90 * S);
    polls.push([swap, song("B", 1 * S)]);
    expect(replay(polls).out).toEqual([{ id: "A", verdict: "stale", ran: 200 }]);
  });
});

describe("70805-2: nothing playing moves the change bound (handoff.ts:147)", () => {
  it("a song first seen after an idle gap, seeked ahead, cannot start before the previous song stopped", () => {
    // A ends into silence at T + 100 s; B is first seen at T + 130 s already 120 s in (seeked),
    // and gives way to C at T + 139 s. B was current at most 39 s of 200: a skip.
    const polls: Poll[] = [
      ...playing("A", T, T, T + 96 * S),
      [T + 100 * S, null],
      [T + 130 * S, song("B", 120 * S)],
      [T + 140 * S, song("C", 1 * S)],
    ];
    expect(replay(polls).out).toEqual([
      { id: "A", verdict: "commit", ran: 100 },
      { id: "B", verdict: "skip", ran: 39 },
    ]);
  });
});

describe("70805-4: a relayed state of the song on the bar is dated at its sample (handoff.ts:94-97, :126-127)", () => {
  it("the same song relayed 25 s late bounds the change at its sample, not its receipt (:165)", () => {
    // A (150 s) watched live to T + 30 s; a relayed state sampled at T + 40 s lands at T + 65 s
    // (progress aged to 65 s); the user skipped to B at T + 45 s. A ran 45 s (30%): a skip.
    const polls: Poll[] = [
      ...playing("A", T, T, T + 30 * S, 6 * S, 150 * S),
      [T + 65 * S, song("A", 65 * S, 150 * S), T + 40 * S],
      [T + 65.8 * S, song("B", 20.8 * S)],
    ];
    expect(replay(polls).out).toEqual([{ id: "A", verdict: "skip", ran: 45 }]);
  });

  it("a song first seen paused, then relayed playing, starts at receipt − aged progress (:181)", () => {
    // A (150 s) first seen paused at 5 s; a playing state sampled at T + 10 s lands at T + 30 s
    // with its progress aged to the receipt (34 s), so A started at T − 4 s; B takes over at
    // T + 53.5 s. A ran 57.5 s of 150 (bar 60 s, outside the 1.5 s band): a skip.
    const polls: Poll[] = [
      [T, song("A", 5 * S, 150 * S, false)],
      [T + 30 * S, song("A", 34 * S, 150 * S), T + 10 * S],
      [T + 54 * S, song("B", 0.5 * S)],
    ];
    expect(replay(polls).out).toEqual([{ id: "A", verdict: "skip", ran: 58 }]);
    const a = replay(polls.slice(0, 2)).current!;
    expect(a.startAt).toBe(T - 4 * S);
  });
});

describe("70805-5: the beacon's fields on the same-song branch (handoff.ts:84-87, :177, :180)", () => {
  it("endAt is receipt + duration − progress, and maxProgress keeps the furthest position", () => {
    const polls: Poll[] = [
      [T, song("A", 10 * S)],
      [T + 6 * S, song("A", 16 * S)],
    ];
    const a = replay(polls).current!;
    expect(a.endAt).toBe(T + 190 * S);
    // A seek back to 2 s mid-song is a seek (not repeat-one); the furthest position stays 16 s.
    polls.push([T + 12 * S, song("A", 2 * S)]);
    const b = replay(polls).current!;
    expect(b.maxProgress).toBe(16 * S);
    expect(b.endAt).toBe(T + 210 * S);
  });
});
