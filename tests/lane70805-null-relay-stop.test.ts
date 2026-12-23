// Lane 70805, finding 70805-6 (red at da80f19b, fixed by 3e5c3db5, lane 70862): an answer of
// "nothing playing" sampled before its receipt (a relayed state, handoff.ts:94-97, :126-127
// "`sampledAt` is when the provider took the state") ended the song on the bar at the receipt
// (:146 was `stop(prev, receivedAt)`, now `stop(prev, sampled)`), though the song had already
// stopped by the sample.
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

describe("70805-6: a relayed 'nothing playing' ends the song by its sample", () => {
  it("A watched to 60 s, nothing playing sampled at 66 s and received at 90 s: A ran at most 66 s (33%), a skip", () => {
    let current: HandoffTrack | null = null;
    let lastChangeAt: number | null = null;
    for (let t = T; t <= T + 60 * S; t += 6 * S) {
      const f = foldHandoff(current, song("A", t - T), t, lastChangeAt);
      current = f.current;
      lastChangeAt = f.lastChangeAt;
    }
    const f = foldHandoff(current, null, T + 90 * S, lastChangeAt, T + 66 * S);
    expect(f.finished!.endedAt).toBeLessThanOrEqual(T + 66 * S);
    expect(judgeFinished(f.finished!, T + 90 * S, true)).toBe("skip");
  });

  it("control: a live 'nothing playing' (sampled at its receipt) still ends the song at the receipt", () => {
    let current: HandoffTrack | null = null;
    for (let t = T; t <= T + 60 * S; t += 6 * S) current = foldHandoff(current, song("A", t - T), t, null).current;
    const f = foldHandoff(current, null, T + 66 * S, null);
    expect(f.finished!.endedAt).toBe(T + 66 * S);
  });
});
