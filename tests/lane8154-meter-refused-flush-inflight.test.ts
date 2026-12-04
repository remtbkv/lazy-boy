// Lane 8154 (finding 8137-3, case from lane 8137's probe of ab64124). Pure MeterAggregate:
// no store, no fetch, no Spotify. Requests that finish while a refused write is out count
// toward the next 200, so dropping them (resetting the count to 0) makes the flush late.
import { describe, expect, it } from "vitest";
import { FLUSH_EVERY_INVOCATIONS, MeterAggregate, type MeterSample } from "@/lib/budget/meter";

const sample = (uid = "u1"): MeterSample => ({
  day: "2026-12-03",
  route: "/api/now-playing",
  uid,
  invocations: 1,
  cpuUs: 1000,
  wallMs: 2,
  bytes: 10,
});

describe("ab64124: a refused flush keeps every count once", () => {
  it("invocations recorded while the refused write was out count toward the next 200", async () => {
    const m = new MeterAggregate();
    const t0 = 6_000_000_000;
    for (let i = 0; i < FLUSH_EVERY_INVOCATIONS; i++) m.record(sample());
    const refuseAfter = (n: number) => async () => {
      for (let i = 0; i < n; i++) m.record(sample());
      throw new Error("telemetry store down");
    };
    expect(await m.flush(refuseAfter(150), t0)).toBe(false);
    for (let i = 0; i < 49; i++) m.record(sample());
    expect(m.due(t0 + 1)).toBe(false); // 199 since the attempt
    m.record(sample());
    expect(m.due(t0 + 1)).toBe(true); // 200 since the attempt
  });
});
