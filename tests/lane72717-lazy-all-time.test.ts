// Lane 72717: Home builds the All time list out of the history payload at its first use, not on every landing or
// patch of the payload (den-home.tsx memoryAllTime, memory-rows.ts lazyAllTime). In the lab a repeat open spent
// ~105 ms at 4x CPU on buildAllTime before lb:history-ready. The risks: a lazy list that differs from the eager
// one, a list built before anyone asks for it, and a list built twice per payload. den-home's own All time
// behaviors (a click answered from memory, a refresh asking for no rows, the payload's list replacing the
// server's) stay held by tests/lane70174-den-home-gaps.test.ts D11b-D11d.
import { describe, expect, it } from "vitest";
import type { HistoryPayload } from "@/lib/history-days";
import { buildAllTime, lazyAllTime } from "@/app/(app)/home/memory-rows";

const m = (s: string) => Date.parse(s) / 60000;

const HIST: HistoryPayload = {
  images: ["img-a", "img-b"],
  albums: ["alb-a", "alb-b"],
  sources: ["Mix", "Album B", "Backfill"],
  tracks: [
    ["Alpha", "Ann", 0, 0, 200000],
    ["Beta", "Bob", 1, 1, 0],
    ["Gamma", "Cy", -1, -1, 180000],
    ["alpha", "ANN", 0, 0, 200000],
  ],
  plays: [
    [1, m("2026-12-10T12:00:00Z"), 1],
    [0, m("2026-12-10T11:00:00Z"), 0],
    [2, m("2026-12-09T10:00:00Z"), 2, 1],
    [0, m("2026-12-09T09:00:00Z"), 1, 1],
    [3, m("2026-12-08T08:00:00Z"), 1],
    [1, m("2026-12-08T07:00:00Z"), 0],
  ],
};

/** HIST with a counter on every read of `plays`, the array buildAllTime walks. */
function counted(): { hist: HistoryPayload; reads: () => number } {
  let n = 0;
  const hist = { ...HIST } as HistoryPayload;
  Object.defineProperty(hist, "plays", {
    get: () => {
      n++;
      return HIST.plays;
    },
  });
  return { hist, reads: () => n };
}

describe("lazyAllTime", () => {
  it("answers what buildAllTime answers, with the same limit", () => {
    expect(lazyAllTime(HIST)()).toEqual(buildAllTime(HIST));
    expect(lazyAllTime(HIST, 2)()).toEqual(buildAllTime(HIST, 2));
    expect(lazyAllTime(HIST, 2)()).toHaveLength(2);
  });

  it("builds nothing until it is called", () => {
    const { hist, reads } = counted();
    lazyAllTime(hist);
    expect(reads()).toBe(0);
  });

  it("builds once per payload: every later call returns the same array", () => {
    const { hist, reads } = counted();
    const allTime = lazyAllTime(hist);
    const first = allTime();
    const after = reads();
    expect(after).toBeGreaterThan(0);
    expect(allTime()).toBe(first);
    expect(reads()).toBe(after);
  });

  it("a new payload (a patch) gets its own list", () => {
    const patched: HistoryPayload = { ...HIST, plays: [[2, m("2026-12-11T09:00:00Z"), 0], ...HIST.plays] };
    const before = lazyAllTime(HIST)();
    const after = lazyAllTime(patched)();
    expect(after).toEqual(buildAllTime(patched));
    expect(after.find((r) => r.name === "Gamma")?.plays).toBe((before.find((r) => r.name === "Gamma")?.plays ?? 0) + 1);
  });
});
