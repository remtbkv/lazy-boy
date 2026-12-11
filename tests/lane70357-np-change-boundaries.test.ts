// Lane 70357 (hand mutants over src/lib/np-change.ts at 523a6e6). Each row holds a boundary or
// term np-change.test.ts and lane70187 leave open: a mutant of the line it names passes both of
// them, and this row fails on that mutant while passing at HEAD. The rows go to client_metrics and
// scripts/np-latency.mjs groups them by kind, so a wrong kind moves a row between the skip,
// natural and in-app percentiles Rem reads; a wrong ts_delta moves the §4.1 cross-check.
import { describe, expect, it } from "vitest";
import { npChange, npChangeMeta, npInApp } from "@/lib/np-change";

const T = 1_000_000;
const song = (id: string, progressMs: number, durationMs = 200_000, isPlaying = true) => ({
  track: { id },
  isPlaying,
  progressMs,
  durationMs,
});
// A request sent at T, answered at T+300, painted at T+330. The new song B is 3,000 ms in, so the
// change is estimated at T+300−3,000 = T−2,700; the old answer landed at T−6,000, 3,300 ms earlier.
const base = { shownAt: T - 6_000, next: song("B", 3_000), sentAt: T, receivedAt: T + 300, renderedAt: T + 330, inAppAt: null };
// With A's progress p at the old answer, A had 200,000 − (p + 3,300) ms left at the change.
const leftAt = (left: number) => song("A", 200_000 - 3_300 - left);

describe("70357: natural vs skip at the 2 s slack (np-change.ts:30, :73)", () => {
  it("exactly 2,000 ms left at the change is natural (the slack is inclusive)", () => {
    expect(npChange({ ...base, shown: leftAt(2_000) })?.kind).toBe("natural");
  });
  it("2,001 ms left is a skip", () => {
    expect(npChange({ ...base, shown: leftAt(2_001) })?.kind).toBe("skip");
  });
  it("1,500 ms left is natural: the slack is 2 s, not 1 s", () => {
    expect(npChange({ ...base, shown: leftAt(1_500) })?.kind).toBe("natural");
  });
  it("an old song with no duration (0) is never natural: it files as a skip", () => {
    expect(npChange({ ...base, shown: song("A", 50_000, 0) })?.kind).toBe("skip");
  });
});

describe("70357: the in-app window is 5 s, exclusive (np-change.ts:32, :70)", () => {
  const shown = leftAt(100_000);
  it("4,999 ms after the in-app play went out: in-app", () => {
    expect(npChange({ ...base, shown, inAppAt: T + 300 - 4_999 })?.kind).toBe("in-app");
  });
  it("4,000 ms after: in-app (the window is not 3 s)", () => {
    expect(npChange({ ...base, shown, inAppAt: T + 300 - 4_000 })?.kind).toBe("in-app");
  });
  it("exactly 5,000 ms after: no longer in-app, a skip", () => {
    expect(npChange({ ...base, shown, inAppAt: T + 300 - 5_000 })?.kind).toBe("skip");
  });
});

describe("70357: the away rule at its edges (np-change.ts:39-40)", () => {
  const shown = leftAt(100_000);
  it("hidden at the very moment the shown state was applied: return", () => {
    expect(npChange({ ...base, shown, hiddenAt: base.shownAt })?.kind).toBe("return");
  });
  it("came into view at the very moment the shown state was applied: an ordinary skip", () => {
    expect(npChange({ ...base, shown, hiddenAt: T - 60_000, visibleAt: base.shownAt })?.kind).toBe("skip");
  });
  it("in-app: hidden after the click but before the song was applied is return", () => {
    expect(npInApp({ startedAt: T, shownAt: T + 600, renderedAt: T + 630, hiddenAt: T + 300 }).kind).toBe("return");
  });
});

describe("70357: ts_delta is the change estimate minus Spotify's timestamp (np-change.ts:82, :108)", () => {
  it("change estimated at T−2,700, Spotify stamped T−2,750: ts_delta +50", () => {
    const c = npChange({ ...base, shown: leftAt(100_000), next: { ...song("B", 3_000), timestamp: T - 2_750 } });
    expect(c?.tsDelta).toBe(50);
    expect(npChangeMeta(c!, "poll", 1)).toContain("|ts_delta=50|");
  });
  it("no timestamp: ts_delta is left empty in the meta, not 0", () => {
    const c = npChange({ ...base, shown: leftAt(100_000) });
    expect(c && "tsDelta" in c).toBe(false);
    expect(npChangeMeta(c!, "poll", 1)).toBe("path=poll|kind=skip|p_new=3000|rtt=300|render=30|lag=0|ts_delta=|seq=1");
  });
});
