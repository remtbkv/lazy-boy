// Lane 70187 (finding 70146-8): np-change.ts's bound `value = p_new + rtt + render` needs the new
// song's progress to have run since the change. A new song Spotify answers paused stopped
// counting, so its row is no bound (B paused 1 s in, 5 s after the change: 1,330 filed for a true
// 5,330). NOW_PLAYING_2S §4.1 says an estimate gone wrong is "excluded from the bound and
// counted": the row is filed as kind=paused, which np-latency.mjs's summary groups and counts
// apart from the skip, natural, start and in-app percentiles.
import { describe, expect, it } from "vitest";
import { npChange, npChangeMeta } from "@/lib/np-change";
import { summarize } from "../scripts/np-latency.mjs";

const T = 1_000_000;
const song = (id: string, progressMs: number, isPlaying = true) => ({
  track: { id },
  isPlaying,
  progressMs,
  durationMs: 200_000,
});
// Old song A playing at 100 s, received 6 s before the request: a mid-song change is a skip.
const base = { shown: song("A", 100_000), shownAt: T - 6_000, sentAt: T, receivedAt: T + 300, renderedAt: T + 330, inAppAt: null };
const LATENCY_KINDS = ["skip", "natural", "start", "in-app"];

describe("70146-8: a new song answered paused is filed apart from the bound's samples", () => {
  it("B began at T−5 s and was paused 1 s in: true 5,330 ms; not filed as a 1,330 ms skip", () => {
    const c = npChange({ ...base, next: song("B", 1_000, false) });
    expect(c).not.toBeNull();
    expect(LATENCY_KINDS).not.toContain(c!.kind);
    expect(c!.kind).toBe("paused");
    expect(c).toMatchObject({ value: 1_330, pNew: 1_000, rtt: 300, render: 30 });
  });

  it("from an empty bar, a paused new song is paused, not start", () => {
    expect(npChange({ ...base, shown: null, next: song("B", 1_000, false) })?.kind).toBe("paused");
  });

  it("np-latency's summary counts the paused row apart: the skip percentiles hold only the real skip", () => {
    const skip = npChange({ ...base, next: song("B", 2_000) })!;
    const paused = npChange({ ...base, next: song("C", 1_000, false) })!;
    const s = summarize([
      { value: skip.value, meta: npChangeMeta(skip, "poll", 1) },
      { value: paused.value, meta: npChangeMeta(paused, "poll", 2) },
    ]);
    expect(s).toEqual([
      { path: "poll", kind: "paused", n: 1, p50: 1_330, p95: 1_330, max: 1_330 },
      { path: "poll", kind: "skip", n: 1, p50: 2_330, p95: 2_330, max: 2_330 },
    ]);
  });
});

describe("controls the fix must leave green", () => {
  it("the same answer playing is a skip whose bound holds: 2,330 against a true 2,180", () => {
    const change = T + 150 - 2_000;
    const c = npChange({ ...base, next: song("B", 2_000) });
    expect(c?.kind).toBe("skip");
    expect(c!.value).toBe(2_330);
    expect(c!.value).toBeGreaterThanOrEqual(base.renderedAt - change);
  });

  it("a tab that was away still files return, paused new song or not", () => {
    expect(npChange({ ...base, next: song("B", 1_000, false), hiddenAt: T - 3_000 })?.kind).toBe("return");
  });
});
