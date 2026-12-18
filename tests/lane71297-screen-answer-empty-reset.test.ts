// Finding 71297-1 (lane 71387): src/lib/now-playing-poll.ts:147
// `if (!shown) return { action: "apply", mem: { ...mem, emptySince: null } };`
// An empty answer on an empty bar clears a held empty. Without the reset, a held empty from an
// earlier song (A) survives, and after song C is shown by another path (a relayed state, an
// in-app play) one lone empty answer within EMPTY_STALE_MS is applied at once instead of held.
// Lane 71297's probe (its REPORT.md, M21), setup copied from tests/now-playing-screen.test.ts.
import { describe, expect, it } from "vitest";
import { NO_SCREEN_MEMORY, screenAnswer, type PolledPlaying } from "@/lib/now-playing-poll";

const song = (id: string, progressMs: number, durationMs = 200_000): PolledPlaying => ({
  track: { id },
  isPlaying: true,
  progressMs,
  durationMs,
});

describe("screenAnswer: an empty answer on an empty bar clears a held empty (71297-1)", () => {
  it("a held empty from song A does not confirm a lone empty answer for song C", () => {
    // 0: song A shown, Spotify answers empty: held, emptySince 0.
    const r1 = screenAnswer(song("A", 60_000), null, 0, NO_SCREEN_MEMORY);
    expect(r1.action).toBe("hold");
    expect(r1.mem.emptySince).toBe(0);
    // 300: the bar went empty by another path; this tab's poll answers empty.
    const r2 = screenAnswer(null, null, 300, r1.mem);
    expect(r2.action).toBe("apply");
    expect(r2.mem.emptySince).toBeNull();
    // 3000: song C shown by another path; one empty answer is held and asked again.
    const r3 = screenAnswer(song("C", 60_000), null, 3000, r2.mem);
    expect(r3.action).toBe("hold");
  });
});
