// Lane 8025, finding 8025-1: a failed flush puts its taken counts back with record(), which
// also adds them back to invocationsSinceFlush. Once 200 or more invocations are pending, due()
// is true again at once, so against a dead telemetry store every request's finish starts a new
// 4-second attempt, against meter.ts:8-9 ("Attempts are at most a minute apart, so a dead
// telemetry store costs one 4-second attempt a minute, not one per request") and the test name
// in tests/budget-meter.test.ts ("a failed flush waits a minute before the next attempt").
// Pure MeterAggregate: no store, no fetch, no Spotify.
import { describe, expect, it } from "vitest";
import { FLUSH_EVERY_INVOCATIONS, FLUSH_EVERY_MS, MeterAggregate } from "@/lib/budget/meter";

const sample = () => ({
  day: "2026-12-03",
  route: "/api/now-playing",
  uid: "u1",
  invocations: 1,
  cpuUs: 1000,
  wallMs: 2,
  bytes: 10,
});
const refuse = async () => Promise.reject(new Error("telemetry store down"));

describe("8025-1: a failed flush backs off a minute however many counts it kept", () => {
  it("200 pending invocations, a refused flush, one more request: not due until a minute later", async () => {
    const m = new MeterAggregate();
    const t0 = 3_000_000_000;
    for (let i = 0; i < FLUSH_EVERY_INVOCATIONS; i++) m.record(sample());
    expect(m.due(t0)).toBe(true);
    expect(await m.flush(refuse, t0)).toBe(false);
    m.record(sample()); // the next request's finish
    expect(m.due(t0 + 1)).toBe(false);
    expect(m.due(t0 + FLUSH_EVERY_MS)).toBe(true);
  });

  it("a request a second over a dead store: attempts in a minute", async () => {
    const m = new MeterAggregate();
    const t0 = 4_000_000_000;
    for (let i = 0; i < FLUSH_EVERY_INVOCATIONS; i++) m.record(sample());
    let attempts = 0;
    const counting = async () => {
      attempts++;
      throw new Error("telemetry store down");
    };
    for (let s = 0; s < 60; s++) {
      const now = t0 + s * 1000;
      m.record(sample());
      if (m.due(now)) await m.flush(counting, now);
    }
    expect(attempts).toBe(1);
  });
});
