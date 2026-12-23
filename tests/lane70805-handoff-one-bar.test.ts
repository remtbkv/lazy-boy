// Lane 70805, finding 70805-3: handoff.ts:4-5 "Keep the constants in ONE place — the 0.40 bar is
// the same SKIP_FRACTION the store applies in recomputeSkipFlags (skip-rule.ts owns it)".
// gates.test.ts checks db.ts and that the value is 0.4, which a re-declared literal in handoff.ts
// also passes. Here skip-rule.ts's constant moves, and Home's bar must move with it.
import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/skip-rule", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/skip-rule")>()),
  SKIP_FRACTION: 0.5,
}));

import { HANDOFF_SKIP_FRACTION, judgeHandoff } from "@/lib/handoff";

describe("70805-3: Home's skip bar is skip-rule.ts's SKIP_FRACTION, not a copy", () => {
  it("moving SKIP_FRACTION to 0.5 moves Home's bar: 45% of the song is then a skip", () => {
    const T = 1_000_000_000;
    expect(HANDOFF_SKIP_FRACTION).toBe(0.5);
    expect(judgeHandoff({ seenAt: T, sawPlaying: true, startAt: T - 90_000, durationMs: 200_000 }, T, T, true)).toBe("skip");
    expect(judgeHandoff({ seenAt: T, sawPlaying: true, startAt: T - 110_000, durationMs: 200_000 }, T, T, true)).toBe("commit");
  });
});
