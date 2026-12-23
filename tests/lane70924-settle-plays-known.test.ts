// Finding 70924-1 (lane 70924): settlePayloads' fallback branch answers playsKnown: true with the
// history half null, against PayloadSettle.playsKnown's own doc, "Whether the set may claim a
// song was never played (only when the history half is in)" (src/lib/home-recovery.ts:69).
// Shrunk case: settlePayloads(null, null). Found by seed 0x70924 (first failing case: lib null,
// hist null); the only failing classes over 3 seeds x 2500 cases were null/null and empty/null.
import { describe, expect, it } from "vitest";
import { settlePayloads } from "@/lib/home-recovery";

describe("70924-1: playsKnown only when the history half is in", () => {
  it("shrunk case: both halves null", () => {
    expect(settlePayloads(null, null).playsKnown).toBe(false);
  });
  it("empty library, history null (the other failing class)", () => {
    expect(settlePayloads({ tracks: [] }, null).playsKnown).toBe(false);
  });
  it("unchanged: the history half in still knows plays, built or not", () => {
    expect(settlePayloads(null, { tracks: [] }).playsKnown).toBe(true);
    expect(settlePayloads(null, { tracks: [["b"]] }).playsKnown).toBe(true);
    expect(settlePayloads({ tracks: [["a"]] }, null).playsKnown).toBe(false);
  });
});
