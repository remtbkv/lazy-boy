// Lane 71252 kill tests for handoff.ts (lane folder only, not the repo). Green at 1af56da3.
// K1 kills H5 (changedAt = the first paused look's receipt) and H7 (changedAt = the previous
// song's last sample): handoff.ts:94-95 "When this tab watched the song replace the one before it
// (that song's end, the fold's lastChangeAt)" and :24-26 "A song first seen paused right after the
// song before it starts at that song's end instead (pause time counts)".
// K2 kills H2 (the nothing-playing branch without stop()'s start bound): handoff.ts:147-148 "never
// before it started", and 3e5c3db5's message "still never before its start".
// Landed by lane 71300 for findings 71252-1 (K1) and 71252-2 (K2).
import { describe, expect, it } from "vitest";
import { foldHandoff, judgeFinished, type HandoffAnswer, type HandoffTrack } from "@/lib/handoff";
import { isSkip } from "@/lib/skip-rule";

const S = 1_000;
const T = 1_000_000_000;
const song = (id: string, progressMs: number, isPlaying = true, durationMs = 200 * S): HandoffAnswer => ({
  track: { id, title: id, artist: "x", albumImage: null },
  isPlaying,
  progressMs,
  durationMs,
  context: null,
});
type Poll = [at: number, answer: HandoffAnswer];
function replay(polls: Poll[]) {
  let current: HandoffTrack | null = null;
  let lastChangeAt: number | null = null;
  const out: { id: string; verdict: string; startAt: number | null; endedAt: number }[] = [];
  for (const [at, answer] of polls) {
    const f = foldHandoff(current, answer, at, lastChangeAt);
    current = f.current;
    lastChangeAt = f.lastChangeAt;
    if (f.finished)
      out.push({ id: f.finished.p.id, verdict: judgeFinished(f.finished, at, true), startAt: f.finished.p.startAt, endedAt: f.finished.endedAt });
  }
  return out;
}
const iso = (t: number) => new Date(t).toISOString();

describe("71252 K1: a song first seen paused mid-progress starts at the change, not at its first look", () => {
  it("A polled every 20 s to 80 s, B replaces it at 100 s, plays 10 s, is first seen paused at 10 s (110 s), resumes at 180 s, C at 185 s: B current 85 s of 200, a play", () => {
    const polls: Poll[] = [];
    for (let t = 0; t <= 80; t += 20) polls.push([T + t * S, song("A", t * S)]);
    for (let t = 110; t <= 176; t += 6) polls.push([T + t * S, song("B", 10 * S, false)]);
    polls.push([T + 182 * S, song("B", 12 * S)]);
    polls.push([T + 186 * S, song("C", 1 * S)]);
    // The store: B ran from A's end (100 s) to its own (185 s), 85 s of 200.
    expect(isSkip(iso(T + 100 * S), iso(T + 185 * S), 200 * S)).toBe(0);
    const b = replay(polls).find((r) => r.id === "B")!;
    expect(b.startAt).toBe(T + 100 * S);
    expect(b.endedAt).toBe(T + 185 * S);
    expect(b.verdict).toBe("commit");
  });

  // Since Rem's call 1 A (Dec 23, 2026; lane 72720): B's first look is paused at 10 s, so A ended
  // somewhere in [80 s, 100 s] and B ran 70-90 s; the bar lies inside that window, so Home shows
  // the row as pending until the store lists it, where it used to rule the skip from 100 s.
  it("the same, B resumed at 165 s and C at 170 s: B current 70-90 s of 200 (A ended between its last sample, 80 s, and 100 s), the bar inside: pending", () => {
    const polls: Poll[] = [];
    for (let t = 0; t <= 80; t += 20) polls.push([T + t * S, song("A", t * S)]);
    for (let t = 110; t <= 164; t += 6) polls.push([T + t * S, song("B", 10 * S, false)]);
    polls.push([T + 166 * S, song("B", 11 * S)]);
    polls.push([T + 171 * S, song("C", 1 * S)]);
    expect(isSkip(iso(T + 100 * S), iso(T + 170 * S), 200 * S)).toBe(1);
    const b = replay(polls).find((r) => r.id === "B")!;
    expect(isSkip(iso(T + 80 * S), iso(T + 170 * S), 200 * S)).toBe(0);
    expect(b.endedAt).toBe(T + 170 * S);
    expect(b.verdict).toBe("pending");
  });
});

describe("71252 K2: a relayed nothing-playing sampled before the song's start ends it no earlier than its start", () => {
  it("A first seen playing at 6 s at T+106 s (start T+100 s); a null sampled at T+90 s arrives at T+110 s", () => {
    const a = foldHandoff(null, song("A", 6 * S), T + 106 * S, null).current!;
    expect(a.startAt).toBe(T + 100 * S);
    const f = foldHandoff(a, null, T + 110 * S, null, T + 90 * S);
    expect(f.finished!.endedAt).toBe(T + 100 * S);
    expect(f.lastChangeAt).toBe(T + 100 * S);
  });
});
