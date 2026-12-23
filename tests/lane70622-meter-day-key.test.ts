// Lane 70622 (hand mutant K1 over src/lib/budget/meter.ts:29): the aggregate sums by (UTC day,
// route, user) (meter.ts:2). With the day dropped from keyOf, counts recorded after UTC midnight
// merge into the pending row of the day before and are stored under that day: up to a minute's
// worth normally, and every count of a telemetry outage that spans midnight, since a refused
// flush keeps them pending. Pure MeterAggregate: no store, no fetch, no Spotify.
import { describe, expect, it } from "vitest";
import { MeterAggregate, type MeterSample } from "@/lib/budget/meter";

const sample = (day: string, cpuUs: number): MeterSample => ({
  day,
  route: "/api/now-playing",
  uid: "u1",
  invocations: 1,
  cpuUs,
  wallMs: 2,
  bytes: 10,
});

describe("MeterAggregate keys by the UTC day", () => {
  it("K1: one route and user either side of midnight are two rows, each on its own day", async () => {
    const m = new MeterAggregate();
    m.record(sample("2026-12-11", 1000));
    m.record(sample("2026-12-12", 300));
    expect(m.rows().map((r) => [r.day, r.invocations, r.cpuUs])).toEqual([
      ["2026-12-11", 1, 1000],
      ["2026-12-12", 1, 300],
    ]);
    // A refused flush keeps them apart too.
    expect(await m.flush(async () => Promise.reject(new Error("telemetry store down")), 1_000)).toBe(false);
    m.record(sample("2026-12-12", 200));
    expect(m.rows().map((r) => [r.day, r.invocations, r.cpuUs])).toEqual([
      ["2026-12-11", 1, 1000],
      ["2026-12-12", 2, 500],
    ]);
  });
});
