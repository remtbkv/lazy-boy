// Lane 70923: the fixed-seed cases the seeded properties of src/lib/np-change.ts shrank to.
// Each row names its finding, its seed (from lane70923-np-change-props.test.ts) and the promise.
import { describe, expect, it } from "vitest";
import { npChange } from "@/lib/np-change";

const song = (id: string, progressMs: number, durationMs = 200_000, isPlaying = true) => ({
  track: { id },
  isPlaying,
  progressMs,
  durationMs,
});

// np-change.ts:32 "A change this soon after an in-app play is that play landing." A click that
// went out after the change (by the answer's own estimate, receivedAt − p_new) cannot be what
// caused it; the row belongs with natural or skip.
describe("70923-1: an in-app click after the change does not make it kind=in-app", () => {
  it("hand-shrunk: A runs out at 1,010,000, B plays, the user clicks at 1,012,000, the poll lands B at 3 s → natural", () => {
    const c = npChange({
      shown: song("A", 190_000),
      shownAt: 1_000_000,
      next: song("B", 3_000),
      sentAt: 1_012_900,
      receivedAt: 1_013_000,
      renderedAt: 1_013_000,
      inAppAt: 1_012_000,
    });
    // change estimate 1,013,000 − 3,000 = 1,010,000, two seconds before the click
    expect(c?.kind).toBe("natural");
  });

  it("seed 20261215 shrunk: A ran out at 1,028,000, B changed at 1,048,000, click at 1,054,000, B at 6.6 s → natural", () => {
    const c = npChange({
      shown: song("A", 172_000),
      shownAt: 1_003_000,
      next: song("B", 6_600),
      sentAt: 1_054_574,
      receivedAt: 1_054_600,
      renderedAt: 1_054_600,
      inAppAt: 1_054_000,
    });
    expect(c?.kind).toBe("natural");
  });

  it("seed 461091 shrunk: B skipped to at 1,008,000 (A had 10 s left), the click lands between the reply (1,027,600) and a 3 s frame (1,030,600) → skip", () => {
    const c = npChange({
      shown: song("A", 182_000),
      shownAt: 1_001_000,
      next: song("B", 19_299),
      sentAt: 1_026_484,
      receivedAt: 1_027_600,
      renderedAt: 1_030_600,
      inAppAt: 1_030_000,
    });
    expect(c?.kind).toBe("skip");
  });

  it("seed 12648430 shrunk: the click lands between the reply (1,091,076) and the frame (1,091,100) → natural", () => {
    const c = npChange({
      shown: song("A", 190_000),
      shownAt: 1_001_000,
      next: song("B", 38_899),
      sentAt: 1_090_401,
      receivedAt: 1_091_076,
      renderedAt: 1_091_100,
      inAppAt: 1_091_000,
    });
    expect(c?.kind).toBe("natural");
  });

  it("control: a click before the change estimate is still that play landing (in-app)", () => {
    const c = npChange({
      shown: song("A", 60_000),
      shownAt: 1_000_000,
      next: song("B", 500),
      sentAt: 1_002_900,
      receivedAt: 1_003_000,
      renderedAt: 1_003_016,
      inAppAt: 1_001_000,
    });
    expect(c?.kind).toBe("in-app");
  });

  // Lane 70997, finding 70991-2: lane 70960's commit promises in-app when the click went out "at or
  // before the change estimate"; this pins the "at" (np-change.ts:72's `<=`, which `<` would break).
  it("a click exactly at the change estimate is still that play landing (in-app)", () => {
    const c = npChange({
      shown: song("A", 100_000),
      shownAt: 1_000_000,
      next: song("B", 3_000),
      sentAt: 1_012_900,
      receivedAt: 1_013_000,
      renderedAt: 1_013_000,
      inAppAt: 1_010_000, // change estimate 1,013,000 − 3,000 = 1,010,000
    });
    expect(c?.kind).toBe("in-app");
  });

  // Lane 71259: lane 70960's commit (6f993385) files kind=in-app "only when the click went out at or
  // before the change estimate", and np-change.ts:71 says "A click after the change estimate cannot
  // be what caused it (finding 70923-1)". lane70923-np-change-fixed.test.ts pins the "at" edge and
  // clicks 2 s or more after the estimate; these rows pin the other side of the edge: a click 1 ms
  // after the estimate, and one inside the reply's leg (after the estimate, before the reply landed).
  // Lane 71320, finding 71259-1: the two after-estimate rows of lane 71259's test, moved here.
  // A shown at 100 s of 200 s at 1,000,000; the poll (sent 1,012,900, received 1,013,000) answers B
  // 3,000 ms in, so the change estimate is 1,013,000 − 3,000 = 1,010,000 and A had 90 s left: a skip.
  const base = {
    shown: song("A", 100_000),
    shownAt: 1_000_000,
    next: song("B", 3_000),
    sentAt: 1_012_900,
    receivedAt: 1_013_000,
    renderedAt: 1_013_000,
  };
  it("click 1 ms after the estimate (1,010,001): skip, not in-app", () => {
    expect(npChange({ ...base, inAppAt: 1_010_001 })?.kind).toBe("skip");
  });
  it("click 50 ms after the estimate, inside the reply's 100 ms leg: skip, not in-app", () => {
    expect(npChange({ ...base, inAppAt: 1_010_050 })?.kind).toBe("skip");
  });
});

// np-change.ts:23-24 (before lane 70960 reworded it) "How long after the change the last answer still showing the old song
// landed (0 = none): Spotify's lag, not ours." lagHint is measured from the change estimate,
// which runs late by the new reply's leg, so an old answer that landed up to that leg after the
// true change reads 0. Seed 461091 shrunk (A ran out at 1,000,962; the old answer landed at
// 1,001,000; the new reply's leg 61 ms).
describe("70923-2: lagHint 0 when an answer showing the old song landed after the change", () => {
  const i = {
    shown: song("A", 199_000),
    shownAt: 1_001_000,
    next: song("B", 46_938),
    sentAt: 1_047_541,
    receivedAt: 1_047_961,
    renderedAt: 1_048_000,
    inAppAt: null,
  };
  const trueChange = 1_000_962;
  const replyLeg = 1_047_961 - 1_047_900; // received − Spotify's sample
  it("pin (green): lagHint lies in [true lag − the reply's leg, true lag]", () => {
    const c = npChange(i)!;
    const L = i.shownAt - trueChange;
    expect(c.lagHint).toBeLessThanOrEqual(L);
    expect(c.lagHint).toBeGreaterThanOrEqual(Math.max(0, L - replyLeg));
  });
  // Lane 70960: lane 70923's "literal reading of (0 = none)" row is left out: 70923-2 is fixed in
  // the comment (np-change.ts:23-25), so that row stays red by design. The 70923-3 row (a pause on
  // the new song before the sample) is left out too: it is Rem's call and stays red until he rules.
});
