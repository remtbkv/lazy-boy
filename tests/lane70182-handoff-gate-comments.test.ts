// 70144-3 (doc drift): two comments described Home's handoff gate as 30 s of observed progress,
// which an early skip never passes so "nothing has to be retracted later":
//   den-home.tsx, over provisionalsRef: "Gated on ≥30s of observed progress, because that is
//     what Spotify itself records as a play: an early skip never gets a row, so nothing has to
//     be retracted later."
//   optimistic-play.ts's header: "Spotify only records plays that ran ≥30s, so callers gate on
//     observed progress — an early skip never gets a provisional row at all."
// The gate is handoff.ts judgeHandoff: how long the song was CURRENT against 40% of its length,
// the 30 s floor only for an unknown length, and a run within 1.5 s of the bar mints a PENDING
// row the store may never list, which the 5-minute TTL retracts. Ported from lane 70144's
// lane70144-3-handoff-gate-comments.test.ts.
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { judgeHandoff } from "@/lib/handoff";

const T = 1_000_000_000;
const src = (p: string) => fs.readFileSync(path.join(process.cwd(), p), "utf8");
/** The text from `from` up to `to`, so a check reads one comment block, not the whole file. */
const between = (text: string, from: string, to: string) => {
  const a = text.indexOf(from);
  const b = text.indexOf(to, a);
  expect(a).toBeGreaterThanOrEqual(0);
  expect(b).toBeGreaterThan(a);
  return text.slice(a, b);
};

describe("70144-3: the handoff gate as the comments state it", () => {
  it("control, the rule: 20 s current of a 45 s song mints (44%), 60 s of 200 s does not (30%), 80 s of 200 s is pending", () => {
    const v = (ran: number, d: number) =>
      judgeHandoff({ seenAt: T, sawPlaying: true, startAt: T - ran, durationMs: d }, T, T, true);
    expect(v(20_000, 45_000)).toBe("commit");
    expect(v(60_000, 200_000)).toBe("skip");
    expect(v(80_000, 200_000)).toBe("pending");
  });

  it("den-home's handoff comment names the 40% rule and the pending row, not a 30 s progress gate", () => {
    const block = between(src("src/app/(app)/home/den-home.tsx"), "// ---- The play handoff", "const provisionalsRef");
    expect(block).not.toMatch(/≥30s\s+\/\/\s+of observed progress/);
    expect(block).not.toContain("nothing has to be retracted");
    expect(block).toContain("40%");
    expect(block).toMatch(/pending/i);
  });

  it("optimistic-play's header names the 40% rule and the pending row, not a 30 s progress gate", () => {
    const header = between(src("src/lib/optimistic-play.ts"), "// The optimistic play handoff", "export type PlayRow");
    expect(header).not.toContain("Spotify only records plays that ran ≥30s");
    expect(header).toContain("40%");
    expect(header).toMatch(/pending/i);
  });
});
