// Lane 70272 (finding 70158-6, ported from lane 70158's meter pin): one flush at a time. With a
// flush out, due() is false (meter.ts `if (this.flushing || this.pending.size === 0)`), so the
// last request of a 200-invocation burst that lands inside one telemetry write holds a trailing
// flush (request-meter.ts) instead of ending on a refused second flush and leaving its counts to
// a next request a retiring instance never gets. Red on M3 (`this.flushing || ` dropped from
// due); the control stays green on it. No store: `write` is a stub.
import { describe, expect, it } from "vitest";
import { FLUSH_EVERY_INVOCATIONS, MeterAggregate, type MeterSample } from "@/lib/budget/meter";

const sample = (route: string): MeterSample => ({
  day: "2026-12-10",
  route,
  uid: "u1",
  invocations: 1,
  cpuUs: 5,
  wallMs: 1,
  bytes: 0,
});

/** A flush of everything recorded so far whose write stays out until `release()`. */
function heldFlush(m: MeterAggregate, now: number, writes: number[]) {
  let release!: () => void;
  const done = m.flush((rows) => {
    writes.push(rows.length);
    return new Promise<void>((r) => (release = r));
  }, now);
  return { done, release: () => release() };
}

describe("MeterAggregate: nothing is due while a flush is out", () => {
  it("M3/M5: with a flush out, nothing is due and a second flush is refused", async () => {
    const m = new MeterAggregate();
    const t0 = 1_000_000_000;
    m.record(sample("/a"));
    const writes: number[] = [];
    const first = heldFlush(m, t0, writes);
    m.record(sample("/b"));
    expect(m.due(t0 + 2 * 60_000)).toBe(false);
    expect(await m.flush(async (rows) => void writes.push(rows.length), t0 + 2 * 60_000)).toBe(false);
    first.release();
    expect(await first.done).toBe(true);
    expect(writes).toEqual([1]);
    expect(m.rows().map((r) => r.route)).toEqual(["/b"]);
  });

  it("70158-6: 200 invocations recorded inside one write are not due until it ends", async () => {
    const m = new MeterAggregate();
    const t0 = 2_000_000_000;
    m.record(sample("/a"));
    const writes: number[] = [];
    const first = heldFlush(m, t0, writes);
    for (let i = 0; i < FLUSH_EVERY_INVOCATIONS; i++) m.record(sample("/burst"));
    expect(m.due(t0 + 1)).toBe(false);
    first.release();
    await first.done;
  });

  it("control: once the write ends, the counts recorded during it are due", async () => {
    const m = new MeterAggregate();
    const t0 = 3_000_000_000;
    m.record(sample("/a"));
    const writes: number[] = [];
    const first = heldFlush(m, t0, writes);
    for (let i = 0; i < FLUSH_EVERY_INVOCATIONS; i++) m.record(sample("/burst"));
    first.release();
    expect(await first.done).toBe(true);
    expect(m.due(t0 + 1)).toBe(true);
    expect(await m.flush(async (rows) => void writes.push(rows.length), t0 + 1)).toBe(true);
    expect(writes).toEqual([1, 1]);
    expect(m.rows()).toEqual([]);
  });
});
