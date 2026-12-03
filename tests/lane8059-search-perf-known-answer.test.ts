// Lane 8059, finding 8039-2 (row R5.1 of lane 8039's known-answer audit): with the rows on
// screen, a failed stats request (data-hydrated="x") and no visible art, the probe finished in
// its first frame, before the two-frame paint mark landed, and logged `paint=—`. The DOM,
// clock and frames are stubs: no browser, no network.
import { afterEach, describe, expect, it, vi } from "vitest";
import { startSearchProbe } from "@/lib/search-perf";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("search-perf known answers", () => {
  function stubDom(attrs: { query: string; rows: string; hydrated: string }) {
    let now = 1000;
    const frames: (() => void)[] = [];
    const logs: string[] = [];
    vi.stubGlobal("performance", { now: () => now });
    vi.stubGlobal("requestAnimationFrame", (cb: () => void) => frames.push(cb));
    vi.stubGlobal("cancelAnimationFrame", () => {});
    vi.stubGlobal("window", { innerHeight: 800 });
    const el = { dataset: { query: attrs.query, rows: attrs.rows, hydrated: attrs.hydrated }, querySelectorAll: () => [] };
    vi.stubGlobal("document", { querySelector: () => el });
    vi.spyOn(console, "log").mockImplementation((s: string) => void logs.push(s));
    const step = (ms: number) => {
      now += ms;
      const batch = frames.splice(0);
      batch.forEach((f) => f());
    };
    return { logs, step };
  }

  it("R5.1 rows shown, stats failed (x), no art: paint is a time, not a dash", () => {
    const { logs, step } = stubDom({ query: "abc", rows: "3", hydrated: "x" });
    startSearchProbe("abc", "memory");
    for (let i = 0; i < 5; i++) step(16);
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatch(/paint=\d+ms/);
  });
});
