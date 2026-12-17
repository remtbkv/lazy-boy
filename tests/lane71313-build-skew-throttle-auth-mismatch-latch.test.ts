// Lane 71378 (finding 71313-1): the throttled return at src/lib/build-skew.ts:99,
// `return { streak: next, reload: false };`, must carry the authMismatch latch that :90 sets
// when the unpinned /api/build probe mismatches while a reload is throttled. Per :44-45, once
// a probe has mismatched, a poll "match" is a pinned-tab artifact and must not clear the
// streak. Lane 71313's mutant 9 (`return { streak, reload: false };`) dropped the latch on
// that path and passed every test; this case fails on it.
import { describe, expect, it } from "vitest";
import { evaluateSkew } from "@/lib/build-skew";

const T = 1_700_000_000_000;
const MIN = 60_000;

describe("build-skew throttle keeps the auth mismatch latch, lane 71378", () => {
  it("an authoritative mismatch during the throttle latches authMismatch without reloading", () => {
    const decision = evaluateSkew({
      clientBuild: "old",
      serverBuild: "new",
      source: "authoritative",
      now: T + 3 * MIN,
      streak: { since: T, authMismatch: false },
      lastReloadAt: T + 2 * MIN,
      visible: false,
      lastInteractionAt: null,
    });
    expect(decision).toEqual({ streak: { since: T, authMismatch: true }, reload: false });
  });
});
