// Lane 71375, finding 71326-2: the `> 0` in src/lib/handoff.ts:186
// `next.endAt = playing.durationMs > 0 ? receivedAt + playing.durationMs - playing.progressMs : null;`
// was held by no test (lane 71326's mutant M02, `>= 0`, passed the full suite). An answer with an
// unknown duration (playOptimistic's durationMs 0, an in-app play before Spotify answers) predicts
// no end, so a second such answer for the same song must leave endAt null; under `>= 0` it set
// endAt to the receipt and the handoff beacon reported `end=` against an end nobody predicted.
import { describe, expect, it } from "vitest";
import { foldHandoff, type HandoffAnswer } from "@/lib/handoff";

const T = 1_000_000_000;
const unknownDuration: HandoffAnswer = {
  track: { id: "x", title: "x", artist: "a", albumImage: null },
  isPlaying: true,
  progressMs: 0,
  durationMs: 0,
  context: null,
};

describe("71326-2: a playing answer with an unknown duration predicts no end", () => {
  it("the same durationMs 0 answer folded twice for one track leaves current.endAt null", () => {
    const first = foldHandoff(null, unknownDuration, T, null);
    expect(first.current?.endAt).toBeNull();
    const second = foldHandoff(first.current, unknownDuration, T + 1_000, first.lastChangeAt);
    expect(second.finished).toBeNull();
    expect(second.current?.id).toBe("x");
    expect(second.current?.endAt).toBeNull();
  });
});
