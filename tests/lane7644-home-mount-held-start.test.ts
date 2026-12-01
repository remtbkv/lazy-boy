// Lane 7644, finding F4 of lane 7613's audit: the state the now-playing provider already holds
// when Home mounts has its progress as of when the provider took it (playingAt), not as of the
// mount. Home's first fold dated the song's start as mount − progress, late by the state's age,
// and the same-song branch keeps that start (`next.startAt ??=`) for the rest of the song.
import { describe, expect, it } from "vitest";
import { foldHandoff, judgeFinished, type HandoffAnswer, type HandoffTrack } from "@/lib/handoff";

const S = 1_000;
const T = 1_000_000_000;
const song = (id: string, progressMs: number, durationMs = 200 * S): HandoffAnswer => ({
  track: { id, title: id, artist: "x", albumImage: null },
  isPlaying: true,
  progressMs,
  durationMs,
  context: null,
});

/** Home's mount: the held state, sampled at `sampledAt`, folded at `mountAt`; then live polls
 *  (receipt = sample). Each finished song → { id, verdict, ran (s, rounded) }. */
function mountThenPolls(mountAt: number, held: HandoffAnswer, sampledAt: number, polls: [number, HandoffAnswer][]) {
  let f = foldHandoff(null, held, mountAt, null, sampledAt, true);
  let current: HandoffTrack | null = f.current;
  let lastChangeAt = f.lastChangeAt;
  const out: { id: string; verdict: string; ran: number | null }[] = [];
  for (const [at, answer] of polls) {
    f = foldHandoff(current, answer, at, lastChangeAt, at);
    current = f.current;
    lastChangeAt = f.lastChangeAt;
    if (f.finished) {
      const { p, endedAt } = f.finished;
      const ran = p.startAt === null ? null : Math.round(Math.min(endedAt - p.startAt, p.durationMs) / S);
      out.push({ id: p.id, verdict: judgeFinished(f.finished, at, true), ran });
    }
  }
  return out;
}

describe("Home's mount folds the provider's held state at its sample (lane 7644, F4)", () => {
  it("a held state sampled 30 s before mount dates the start at sample − progress, not mount − progress", () => {
    const mountAt = T + 70 * S;
    const sampledAt = mountAt - 30 * S;
    const f = foldHandoff(null, song("A", 40 * S), mountAt, null, sampledAt, true);
    expect(f.current?.startAt).toBe(sampledAt - 40 * S);
    expect(f.current?.startAt).not.toBe(mountAt - 40 * S);
    expect(f.current?.endAt).toBe(sampledAt + 160 * S);
  });

  it("a listen 10 s above the 40% bar, Home mounted on a 30 s old state, commits (it was a skip)", () => {
    // A (200 s, bar 80 s) started at T, held at 40 s, Home mounts 30 s later, A ran 90 s.
    const polls: [number, HandoffAnswer][] = [
      [T + 76 * S, song("A", 76 * S)],
      [T + 82 * S, song("A", 82 * S)],
      [T + 88 * S, song("A", 88 * S)],
      [T + 92 * S, song("B", 2 * S)],
    ];
    expect(mountThenPolls(T + 70 * S, song("A", 40 * S), T + 40 * S, polls)).toEqual([
      { id: "A", verdict: "commit", ran: 90 },
    ]);
  });

  it("the audit's hidden-tab case: a full listen, Home mounted before the wake poll on a state from the song's start, commits", () => {
    // A (210 s) held at 5 s from a boundary poll; the tab comes back at T + 185 s and Home mounts
    // before the return's wake poll lands; A plays out.
    const D = 210 * S;
    const polls: [number, HandoffAnswer][] = [
      [T + 186 * S, song("A", 186 * S, D)],
      [T + 192 * S, song("A", 192 * S, D)],
      [T + 198 * S, song("A", 198 * S, D)],
      [T + 204 * S, song("A", 204 * S, D)],
      [T + 212 * S, song("B", 2 * S)],
    ];
    expect(mountThenPolls(T + 185 * S, song("A", 5 * S, D), T + 5 * S, polls)).toEqual([
      { id: "A", verdict: "commit", ran: 210 },
    ]);
  });

  it("a held state sampled at the mount itself folds as a live poll", () => {
    const f = foldHandoff(null, song("A", 40 * S), T, null, T, true);
    const g = foldHandoff(null, song("A", 40 * S), T, null, T);
    expect(f).toEqual(g);
  });
});
