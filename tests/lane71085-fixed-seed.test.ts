// Lane 71085, fixed-seed cases for findings 71085-1 and 71085-3, each the shrunk generated case
// (seed and case number named) plus the same thing written by hand, and for 71085-1 a control
// and a case for lane 71122's guard (an image complete at first sight settles a frame later).
// Red at 1d826c2a (lane 71085) and at 04b4cdc5 (lane 71122's branch point); green once
// search-perf.ts settles an already-broken image at sight and drops art numbers on a paint=—
// line. Harness: lane71085-probe-sim.ts (stubbed clock, frames, DOM; no browser, no network).
import { describe, expect, it } from "vitest";
import { startSearchProbe } from "@/lib/search-perf";
import { check, model, runReal, type Act, type Patch } from "./lane71085-probe-sim";

const dom = (at: number, p: Patch): Act => ({ t: "dom", at, p });
const frames = (from: number, n: number, dt = 16): Act[] => Array.from({ length: n }, (_, i) => ({ t: "frame", at: from + dt * (i + 1) }) as Act);
const field = (line: string, k: string) => line.match(new RegExp(`${k}=(\\S+)`))?.[1];

describe("71085-1: an image that failed before the probe first saw it settles like a loaded one (search-perf.ts:76)", () => {
  it("shrunk: seed 710851, unit 2 case 163, 8 actions", () => {
    const s: Act[] = [
      { t: "dom", at: 6383, p: { k: "present", v: true } },
      { t: "dom", at: 11517, p: { k: "query", v: "zeal" } },
      { t: "start", at: 11520, q: "zeal", index: "fallback" },
      { t: "dom", at: 11534, p: { k: "addImg", img: { id: 10, complete: true, nw: 0, top: 700, bottom: 764 } } },
      { t: "frame", at: 11545 },
      { t: "frame", at: 11561 },
      { t: "frame", at: 11577 },
      { t: "frame", at: 31610 },
    ];
    const real = runReal(s, startSearchProbe);
    process.stdout.write(`lane71085 F1 shrunk: ${real.logs.map((l) => l.line).join(" / ")}\n`);
    expect(check(s, real, model(s, "comment"))).toBeNull();
  });

  it("by hand: payload path, one cover on screen that 404'd while the previous query showed it", () => {
    const s: Act[] = [
      dom(1001, { k: "present", v: true }),
      dom(1001, { k: "query", v: "bi" }),
      dom(1001, { k: "rows", v: "1" }),
      dom(1001, { k: "hydrated", v: "1" }),
      dom(1001, { k: "addImg", img: { id: 1, complete: true, nw: 0, top: 10, bottom: 74 } }), // img.complete, naturalWidth 0: broken
      { t: "start", at: 1002, q: "bi", index: "memory" },
      ...frames(1000, 12), // 192 ms
    ];
    const real = runReal(s, startSearchProbe);
    process.stdout.write(`lane71085 F1 by hand, logs after 192 ms: ${JSON.stringify(real.logs.map((l) => l.line))}\n`);
    expect(real.logs).toHaveLength(1);
    expect(field(real.logs[0].line, "artAll")).not.toBe("—");
  });

  it("control: the same cover loaded instead logs within 192 ms", () => {
    const s: Act[] = [
      dom(1001, { k: "present", v: true }),
      dom(1001, { k: "query", v: "bi" }),
      dom(1001, { k: "rows", v: "1" }),
      dom(1001, { k: "hydrated", v: "1" }),
      dom(1001, { k: "addImg", img: { id: 1, complete: true, nw: 64, top: 10, bottom: 74 } }),
      { t: "start", at: 1002, q: "bi", index: "memory" },
      ...frames(1000, 12),
    ];
    const real = runReal(s, startSearchProbe);
    process.stdout.write(`lane71085 F1 control: ${real.logs.map((l) => l.line).join(" / ")}\n`);
    expect(real.logs).toHaveLength(1);
    expect(field(real.logs[0].line, "artAll")).toBe(field(real.logs[0].line, "paint"));
  });

  it("guard (lane 71122): a lazy cover that reads complete before its request starts settles at its load, not at first sight", () => {
    const s: Act[] = ([
      dom(1001, { k: "present", v: true }),
      dom(1001, { k: "query", v: "bi" }),
      dom(1001, { k: "rows", v: "1" }),
      dom(1001, { k: "hydrated", v: "1" }),
      dom(1001, { k: "addImg", img: { id: 1, complete: true, nw: 0, top: 10, bottom: 74 } }), // not requested yet, if a browser says complete
      { t: "start", at: 1002, q: "bi", index: "memory" },
      { t: "frame", at: 1016 }, // first sight
      dom(1020, { k: "requestImg", id: 1 }), // the lazy-load pass starts its fetch before the next frame
      ...frames(1016, 10), // 1032 .. 1176
      { t: "img", at: 1100, id: 1, kind: "load" },
      ...frames(1176, 6),
    ] satisfies Act[]).sort((a, b) => a.at - b.at);
    const real = runReal(s, startSearchProbe);
    process.stdout.write(`lane71085 F1 guard: ${real.logs.map((l) => l.line).join(" / ")}\n`);
    expect(real.logs).toHaveLength(1);
    expect(field(real.logs[0].line, "art1")).toBe("98ms"); // the load at 1100, not first sight at 1016
    expect(check(s, real, model(s, "comment"))).toBeNull();
  });
});

describe("71085-3: no art number on a line whose paint is a dash (search-perf.ts:97-101)", () => {
  it("shrunk: seed 71085, shrink pass case 131, 5 actions", () => {
    const s: Act[] = [
      { t: "dom", at: 1018, p: { k: "present", v: true } },
      { t: "dom", at: 6086, p: { k: "addImg", img: { id: 4, complete: true, nw: 64, top: 10, bottom: 74 } } },
      { t: "start", at: 36362, q: "bitt", index: "memory" },
      { t: "dom", at: 51560, p: { k: "query", v: "bitt" } },
      { t: "frame", at: 56559 },
    ];
    const real = runReal(s, startSearchProbe);
    process.stdout.write(`lane71085 F3 shrunk: ${JSON.stringify(real.logs.map((l) => l.line))}\n`);
    expect(real.logs).toHaveLength(1);
    const line = real.logs[0].line;
    if (field(line, "paint") === "—") {
      expect(field(line, "art1")).toBe("—");
      expect(field(line, "artAll")).toBe("—");
    }
  });

  it("by hand: the tab was in the background, so the first frame comes 25 s after the keystroke", () => {
    const s: Act[] = [
      dom(1000, { k: "present", v: true }),
      dom(1000, { k: "query", v: "rain" }),
      dom(1000, { k: "rows", v: "1" }),
      dom(1000, { k: "hydrated", v: "1" }),
      dom(1000, { k: "addImg", img: { id: 1, complete: true, nw: 64, top: 10, bottom: 74 } }),
      { t: "start", at: 1001, q: "rain", index: "memory" },
      { t: "frame", at: 26001 },
      ...frames(26001, 4),
    ];
    const real = runReal(s, startSearchProbe);
    process.stdout.write(`lane71085 F3 by hand: ${JSON.stringify(real.logs.map((l) => l.line))}\n`);
    expect(real.logs).toHaveLength(1);
    expect(field(real.logs[0].line, "paint") === "—" && field(real.logs[0].line, "art1") !== "—").toBe(false);
  });
});
