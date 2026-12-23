// Lane 71618, finding 71085-4 (decided by lane 71590, DECIDED.md Q88: keep recomputing artAll
// until the line is logged). The probe used to latch artAll once the visible set had held for
// three frames, so a cover that became visible (or finished loading) after that hold, while the
// probe still waited on its stats mark, was left out of the line. Harness: lane71085-probe-sim.ts
// (stubbed clock, frames, DOM; no browser, no network).
import { describe, expect, it } from "vitest";
import { startSearchProbe } from "@/lib/search-perf";
import { runReal, type Act, type Patch } from "./lane71085-probe-sim";

const dom = (at: number, p: Patch): Act => ({ t: "dom", at, p });
const frames = (from: number, n: number, dt = 16): Act[] => Array.from({ length: n }, (_, i) => ({ t: "frame", at: from + dt * (i + 1) }) as Act);
const field = (line: string, k: string) => line.match(new RegExp(`${k}=(\\S+)`))?.[1];
const byTime = (s: Act[]) => s.sort((a, b) => a.at - b.at);

describe("71085-4: artAll counts every cover visible when the line is logged (search-perf.ts, the hold in tick)", () => {
  it("by hand: fallback path, a second cover appears after the hold and loads before the rows are complete", () => {
    const s = byTime([
      dom(1000, { k: "present", v: true }),
      dom(1000, { k: "query", v: "rain" }),
      dom(1000, { k: "rows", v: "1" }),
      dom(1000, { k: "hydrated", v: "0" }), // waiting on the server fallback
      dom(1000, { k: "addImg", img: { id: 1, complete: false, nw: 0, top: 10, bottom: 74 } }),
      { t: "start", at: 1000, q: "rain", index: "fallback" },
      ...frames(1000, 30), // 1016 .. 1480
      { t: "img", at: 1100, id: 1, kind: "load" }, // first cover; the hold completes by ~1160
      dom(1300, { k: "rows", v: "2" }),
      dom(1300, { k: "addImg", img: { id: 2, complete: false, nw: 0, top: 80, bottom: 144 } }),
      { t: "img", at: 1400, id: 2, kind: "load" }, // after the first artAll, before the line
      dom(1500, { k: "hydrated", v: "1" }),
      ...frames(1480, 12),
    ]);
    const real = runReal(s, startSearchProbe);
    process.stdout.write(`lane71618 71085-4 by hand: ${JSON.stringify(real.logs.map((l) => l.line))}\n`);
    expect(real.logs).toHaveLength(1);
    expect(field(real.logs[0].line, "artAll")).toBe("400ms"); // the second cover's load, not the first's (100ms)
  });

  it("by hand: the rows complete while the second cover is still loading: the line waits for it", () => {
    const s = byTime([
      dom(1000, { k: "present", v: true }),
      dom(1000, { k: "query", v: "rain" }),
      dom(1000, { k: "rows", v: "1" }),
      dom(1000, { k: "hydrated", v: "0" }),
      dom(1000, { k: "addImg", img: { id: 1, complete: false, nw: 0, top: 10, bottom: 74 } }),
      { t: "start", at: 1000, q: "rain", index: "fallback" },
      ...frames(1000, 30), // 1016 .. 1480
      { t: "img", at: 1100, id: 1, kind: "load" },
      dom(1300, { k: "rows", v: "2" }),
      dom(1300, { k: "addImg", img: { id: 2, complete: false, nw: 0, top: 80, bottom: 144 } }),
      dom(1400, { k: "hydrated", v: "1" }), // stats lands while cover 2 is loading
      { t: "img", at: 1600, id: 2, kind: "load" },
      ...frames(1480, 20),
    ]);
    const real = runReal(s, startSearchProbe);
    process.stdout.write(`lane71618 71085-4 still loading: ${JSON.stringify(real.logs.map((l) => l.line))}\n`);
    expect(real.logs).toHaveLength(1);
    expect(field(real.logs[0].line, "artAll")).toBe("600ms"); // was 100ms, logged with cover 2 on screen and loading
  });

  it("lane 71085's shrunk case (seed 71085, case 14) with frames after it: a cached cover seen in the finishing frame", () => {
    const s: Act[] = [
      { t: "start", at: 1001, q: "r", index: "fallback" },
      dom(1003, { k: "present", v: true }),
      dom(1004, { k: "query", v: "r" }),
      dom(1006, { k: "addImg", img: { id: 1, complete: false, nw: 0, top: 100, bottom: 164 } }),
      { t: "frame", at: 1100 },
      { t: "img", at: 1519, id: 1, kind: "load" },
      { t: "frame", at: 2100 },
      { t: "frame", at: 2133 },
      { t: "frame", at: 2149 },
      dom(2169, { k: "addImg", img: { id: 4, complete: true, nw: 64, top: -63, bottom: 1 } }),
      dom(3301, { k: "hydrated", v: "x" }),
      { t: "frame", at: 4299 },
      ...frames(4299, 6),
    ];
    const real = runReal(s, startSearchProbe);
    process.stdout.write(`lane71618 71085-4 shrunk: ${JSON.stringify(real.logs.map((l) => l.line))}\n`);
    expect(real.logs).toHaveLength(1);
    expect(field(real.logs[0].line, "artAll")).toBe("3298ms"); // cover 4 first seen at 4299; was 1132ms (cover 1, floored at paint)
  });

  it("control: one cover, nothing arrives after the hold: artAll is its load", () => {
    const s = byTime([
      dom(1000, { k: "present", v: true }),
      dom(1000, { k: "query", v: "rain" }),
      dom(1000, { k: "rows", v: "1" }),
      dom(1000, { k: "hydrated", v: "0" }),
      dom(1000, { k: "addImg", img: { id: 1, complete: false, nw: 0, top: 10, bottom: 74 } }),
      { t: "start", at: 1000, q: "rain", index: "fallback" },
      ...frames(1000, 30),
      { t: "img", at: 1100, id: 1, kind: "load" },
      dom(1500, { k: "hydrated", v: "1" }),
      ...frames(1480, 12),
    ]);
    const real = runReal(s, startSearchProbe);
    process.stdout.write(`lane71618 71085-4 control: ${JSON.stringify(real.logs.map((l) => l.line))}\n`);
    expect(real.logs).toHaveLength(1);
    expect(field(real.logs[0].line, "artAll")).toBe("100ms");
  });
});
