// Lane 70192 (finding 70128-4): the brakes in the units GOTCHAS.md states ("a mismatch must
// hold continuously for 3 min", "one reload per 10 min", "deferred while the tab is visible
// and was touched in the last 60 s"). The other suites build every time from the imported
// constants, so a constant that drifts moves the test with it: INTERACTION_IDLE_MS at 30 s
// passed tests/adversarial/build-skew.test.ts, tests/build-skew-tabs.test.ts and
// scripts/test-build-skew.mjs. Times here are literal; no constant is imported.
import { describe, expect, it } from "vitest";
import { evaluateSkew, NO_SKEW, type SkewInput } from "@/lib/build-skew";

const T = 1_700_000_000_000;
const SEC = 1_000;
const MIN = 60 * SEC;

const input = (over: Partial<SkewInput> = {}): SkewInput => ({
  clientBuild: "old",
  serverBuild: "new",
  source: "authoritative",
  now: T,
  streak: NO_SKEW,
  lastReloadAt: null,
  visible: false,
  lastInteractionAt: null,
  ...over,
});
// A mismatch held exactly 3 min: the debounce is spent.
const NOW = T + 3 * MIN;
const due = (over: Partial<SkewInput> = {}) =>
  input({ now: NOW, streak: { since: T, authMismatch: true }, ...over });

describe("build-skew brakes in literal units, lane 70192", () => {
  it("debounce: 2:59 of mismatch waits, 3:00 reloads", () => {
    expect(evaluateSkew(due({ now: NOW - SEC })).reload).toBe(false);
    expect(evaluateSkew(due()).reload).toBe(true);
  });

  it("throttle: a reload 9:59 ago holds, 10:00 ago allows", () => {
    expect(evaluateSkew(due({ lastReloadAt: NOW - 10 * MIN + SEC })).reload).toBe(false);
    expect(evaluateSkew(due({ lastReloadAt: NOW - 10 * MIN })).reload).toBe(true);
  });

  it("throttle: a reload stamped this very millisecond holds (mutant B9)", () => {
    // Only a stamp in the FUTURE is ignored; one at `now` is a genuine recent reload
    // (another tab of this browser that just reloaded and stamped).
    expect(evaluateSkew(due({ lastReloadAt: NOW })).reload).toBe(false);
  });

  it("control: a stamp 1 ms in the future does not throttle", () => {
    expect(evaluateSkew(due({ lastReloadAt: NOW + 1 })).reload).toBe(true);
  });

  it("deferral: a visible tab touched 59 s ago waits, 60 s ago reloads (mutant B3)", () => {
    expect(evaluateSkew(due({ visible: true, lastInteractionAt: NOW - 59 * SEC })).reload).toBe(false);
    expect(evaluateSkew(due({ visible: true, lastInteractionAt: NOW - 31 * SEC })).reload).toBe(false);
    expect(evaluateSkew(due({ visible: true, lastInteractionAt: NOW - 60 * SEC })).reload).toBe(true);
  });

  it("control: a hidden tab touched 1 s ago reloads", () => {
    expect(evaluateSkew(due({ visible: false, lastInteractionAt: NOW - SEC })).reload).toBe(true);
  });
});
