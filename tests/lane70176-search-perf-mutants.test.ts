// Lane 70176 (hand-mutant pass over src/lib/search-perf.ts): known answers for the ?perf=1
// readout's line, past lane 8059's R5.1. Pinned: the probe ignores the previous query's rows,
// `art1` is floored at the paint mark, `artAll` waits for the visible set to hold three frames
// (a row arriving late is counted), and a stats request slower than 2 s is still waited for (the
// give-up is 20 s). Each with a control. The DOM, clock and frames are stubs (requestAnimationFrame
// ids that cancelAnimationFrame removes, as a browser does): no browser, no network.
import { afterEach, describe, expect, it, vi } from "vitest";
import { startSearchProbe } from "@/lib/search-perf";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

type Img = { complete: boolean; naturalWidth: number; on: Record<string, () => void>; addEventListener: (t: string, f: () => void) => void; getBoundingClientRect: () => { top: number; bottom: number } };

function img(loaded: boolean): Img {
  const i: Img = {
    complete: loaded,
    naturalWidth: loaded ? 64 : 0,
    on: {},
    addEventListener: (t, f) => void (i.on[t] = f),
    getBoundingClientRect: () => ({ top: 10, bottom: 74 }),
  };
  return i;
}

function stubDom() {
  let now = 1000;
  let nextId = 1;
  const frames = new Map<number, () => void>();
  const logs: string[] = [];
  const dom = { query: "", rows: "0", hydrated: "", imgs: [] as Img[] };
  vi.stubGlobal("performance", { now: () => now });
  vi.stubGlobal("requestAnimationFrame", (cb: () => void) => {
    frames.set(nextId, cb);
    return nextId++;
  });
  vi.stubGlobal("cancelAnimationFrame", (id: number) => void frames.delete(id));
  vi.stubGlobal("window", { innerHeight: 800 });
  const el = {
    get dataset() {
      return { query: dom.query, rows: dom.rows, hydrated: dom.hydrated };
    },
    querySelectorAll: () => dom.imgs,
  };
  vi.stubGlobal("document", { querySelector: () => el });
  vi.spyOn(console, "log").mockImplementation((s: string) => void logs.push(s));
  const step = (ms = 16) => {
    now += ms;
    const batch = [...frames.values()];
    frames.clear();
    batch.forEach((f) => f());
  };
  const field = (k: string) => {
    const m = logs[0]?.match(new RegExp(`${k}=(\\S+)`));
    return m ? m[1] : undefined;
  };
  return { logs, step, dom, field, at: () => now };
}

describe("lane 70176: search-perf readout known answers", () => {
  it("the previous query's rows on screen are not this query's: rows and paint come from its own", () => {
    const { logs, step, dom, field } = stubDom();
    Object.assign(dom, { query: "ab", rows: "3", hydrated: "1" }); // "ab" still on screen
    startSearchProbe("abc", "memory");
    for (let i = 0; i < 6; i++) step(); // ~96 ms of the old rows
    expect(logs).toHaveLength(0);
    Object.assign(dom, { query: "abc", rows: "7", hydrated: "1" });
    for (let i = 0; i < 6; i++) step();
    process.stdout.write(`lane70176 own rows: ${logs[0]}\n`);
    expect(logs).toHaveLength(1);
    expect(field("rows")).toBe("7");
    expect(Number(field("paint")?.replace("ms", ""))).toBeGreaterThanOrEqual(96);
  });

  it("art already decoded before its row painted reads art1 = paint, not earlier", () => {
    const { logs, step, dom, field } = stubDom();
    dom.imgs = [img(true)];
    Object.assign(dom, { query: "q", rows: "1", hydrated: "1" });
    startSearchProbe("q", "memory");
    for (let i = 0; i < 8; i++) step();
    process.stdout.write(`lane70176 cached art: ${logs[0]}\n`);
    expect(logs).toHaveLength(1);
    expect(field("art1")).toBe(field("paint"));
    expect(field("paint")).not.toBe("—");
  });

  it("a row whose art arrives after the first visible image loaded is counted in artAll", () => {
    const { logs, step, dom, field } = stubDom();
    const a = img(true);
    dom.imgs = [a];
    Object.assign(dom, { query: "q", rows: "2", hydrated: "1" });
    startSearchProbe("q", "memory");
    step(); // first tick: one loaded image
    const b = img(false);
    dom.imgs = [a, b]; // the second row lands with its art still loading
    for (let i = 0; i < 4; i++) step();
    b.complete = true;
    b.naturalWidth = 64;
    b.on.load(); // at t0 + 80 ms
    for (let i = 0; i < 6; i++) step();
    process.stdout.write(`lane70176 late art: ${logs[0]}\n`);
    expect(logs).toHaveLength(1);
    expect(field("artAll")).toBe("80ms");
    expect(field("art1")).not.toBe("80ms"); // control: art1 is the first image
  });

  it("stats that take 5 s are waited for and logged, not given up on", () => {
    const { logs, step, dom, field } = stubDom();
    Object.assign(dom, { query: "q", rows: "2", hydrated: "" });
    startSearchProbe("q", "memory");
    for (let i = 0; i < 50; i++) step(100); // 5 s, stats pending
    expect(logs).toHaveLength(0);
    dom.hydrated = "1";
    for (let i = 0; i < 4; i++) step();
    process.stdout.write(`lane70176 slow stats: ${logs[0]}\n`);
    expect(logs).toHaveLength(1);
    expect(Number(field("stats")?.replace("ms", ""))).toBeGreaterThanOrEqual(5000);
  });

  it("control: a probe that never sees its query gives up at 20 s with dashes", () => {
    const { logs, step, field } = stubDom();
    startSearchProbe("never", "fetching");
    for (let i = 0; i < 199; i++) step(100);
    expect(logs).toHaveLength(0);
    for (let i = 0; i < 3; i++) step(100);
    expect(logs).toHaveLength(1);
    expect(field("paint")).toBe("—");
    expect(field("rows")).toBe("0");
  });
});
