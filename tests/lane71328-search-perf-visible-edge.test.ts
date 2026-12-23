// Lane 71386, finding 71328-2: fixed cases for both comparisons of the probe's on-screen test,
// src/lib/search-perf.ts:66 `return r.top < window.innerHeight && r.bottom > 0;`, which only the
// seeded generator in lane71085-probe-sim.ts:49-50 drew. A still-loading cover at top -64,
// bottom 0 sits just above the viewport, and one at top 800, bottom 864 starts at the harness's
// innerHeight (INNER_HEIGHT, 800), so :66 counts neither, :145 falls back to `answered`, and the
// line logs within a few frames with artAll=—. Counting either cover would hold the line until the
// 20 s bound (:150). Harness: lane71085-probe-sim.ts (stubbed clock, frames, DOM; no browser).
import { describe, expect, it } from "vitest";
import { startSearchProbe } from "@/lib/search-perf";
import { check, INNER_HEIGHT, model, runReal, type Act, type Patch } from "./lane71085-probe-sim";

const dom = (at: number, p: Patch): Act => ({ t: "dom", at, p });
const frames = (from: number, n: number, dt = 16): Act[] => Array.from({ length: n }, (_, i) => ({ t: "frame", at: from + dt * (i + 1) }) as Act);
const field = (line: string, k: string) => line.match(new RegExp(`${k}=(\\S+)`))?.[1];

// Payload path, one row hydrated, one cover still loading at the given box; 12 frames = 192 ms.
const script = (top: number, bottom: number): Act[] => [
  dom(1001, { k: "present", v: true }),
  dom(1001, { k: "query", v: "bi" }),
  dom(1001, { k: "rows", v: "1" }),
  dom(1001, { k: "hydrated", v: "1" }),
  dom(1001, { k: "addImg", img: { id: 1, complete: false, nw: 0, top, bottom } }),
  { t: "start", at: 1002, q: "bi", index: "memory" },
  ...frames(1000, 12),
];

describe("71328-2: a cover just outside the viewport does not hold the line (search-perf.ts:66)", () => {
  it("loading cover at top -64, bottom 0 is off screen: logs within 192 ms with artAll=—", () => {
    const s = script(-64, 0);
    const real = runReal(s, startSearchProbe);
    process.stdout.write(`lane71386 bottom edge: ${JSON.stringify(real.logs.map((l) => l.line))}\n`);
    expect(real.logs).toHaveLength(1);
    expect(field(real.logs[0].line, "art1")).toBe("—");
    expect(field(real.logs[0].line, "artAll")).toBe("—");
    expect(field(real.logs[0].line, "paint")).not.toBe("—");
    expect(check(s, real, model(s, "comment"))).toBeNull();
  });

  it("loading cover at top 800, bottom 864 starts at innerHeight, so it is off screen too", () => {
    expect(INNER_HEIGHT).toBe(800);
    const s = script(800, 864);
    const real = runReal(s, startSearchProbe);
    process.stdout.write(`lane71386 top edge: ${JSON.stringify(real.logs.map((l) => l.line))}\n`);
    expect(real.logs).toHaveLength(1);
    expect(field(real.logs[0].line, "art1")).toBe("—");
    expect(field(real.logs[0].line, "artAll")).toBe("—");
    expect(field(real.logs[0].line, "paint")).not.toBe("—");
    expect(check(s, real, model(s, "comment"))).toBeNull();
  });
});
