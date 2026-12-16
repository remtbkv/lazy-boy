// Lane 71006, finding 70966-1: a song first seen paused after a change this tab watched starts at that
// change, so its paused lead-in counts as listening (handoff.ts:7-8 "from the instant it became current",
// :12-13 "Pause time counts as listening on both sides."). The 70966-1 block of lane 70966's
// lane70966-handoff-findings.test.ts, with its replay helpers; red at local main df23fced, where
// handoff.ts:181 started the song at its first playing look.
import { describe, expect, it } from "vitest";
import { foldHandoff, judgeFinished, type HandoffAnswer, type HandoffTrack } from "@/lib/handoff";
import { isSkip } from "@/lib/skip-rule";

const S = 1_000;
const T = 1_000_000_000;
const song = (id: string, progressMs: number, durationMs = 200 * S, isPlaying = true): HandoffAnswer => ({
  track: { id, title: id, artist: "x", albumImage: null },
  isPlaying,
  progressMs,
  durationMs,
  context: null,
});
type Poll = [at: number, answer: HandoffAnswer];
/** handoff-fold.test.ts's replay: each finished song → { id, verdict, ran (ms) }. */
function replay(polls: Poll[]) {
  let current: HandoffTrack | null = null;
  let lastChangeAt: number | null = null;
  const out: { id: string; verdict: string; ran: number | null }[] = [];
  for (const [at, answer] of polls) {
    const f = foldHandoff(current, answer, at, lastChangeAt);
    current = f.current;
    lastChangeAt = f.lastChangeAt;
    if (f.finished) {
      const { p, endedAt } = f.finished;
      const ran = p.startAt === null ? null : Math.min(endedAt - p.startAt, p.durationMs > 0 ? p.durationMs : Infinity);
      out.push({ id: p.id, verdict: judgeFinished(f.finished, at, true), ran });
    }
  }
  return out;
}
/** Polls every `step` of one song, from `from` to `to` inclusive, playing since `startAt` at progress 0. */
function playing(id: string, startAt: number, from: number, to: number, step = 6 * S, durationMs = 200 * S): Poll[] {
  const polls: Poll[] = [];
  for (let t = from; t <= to; t += step) polls.push([t, song(id, t - startAt, durationMs)]);
  return polls;
}
function paused(id: string, progressMs: number, from: number, to: number, step = 6 * S, durationMs = 200 * S): Poll[] {
  const polls: Poll[] = [];
  for (let t = from; t <= to; t += step) polls.push([t, song(id, progressMs, durationMs, false)]);
  return polls;
}
/** The generator's saved answers: [ms after its T0, "ID play|pause progress/duration" | null]. */
function literal(rows: [number, string | null][]): Poll[] {
  return rows.map(([t, s]) => {
    if (s === null) return [T + t, null];
    const [id, state, pd] = s.split(" ");
    const [p, d] = pd.split("/").map(Number);
    return [T + t, song(id, p, d, state === "play")];
  });
}
const iso = (t: number) => new Date(t).toISOString();

describe("70966-1: a song first seen paused after a change this tab watched loses its paused lead-in (handoff.ts:12-13, :181 at df23fced)", () => {
  it("hand case: B sits paused 60 s at 0 after A ends, plays 40 s, gives way to C; current 100 s of 200, a play on both sides", () => {
    // Header handoff.ts:12-13: "Pause time counts as listening on both sides." The store: B ran from
    // A's end (T + 200 s) to its own (T + 300 s), 100 s of 200, isSkip 0. Home started B at its
    // first playing look minus progress (T + 260 s) and judged 40 s: a skip.
    const polls: Poll[] = [
      ...playing("A", T, T, T + 198 * S),
      ...paused("B", 0, T + 200.25 * S, T + 254.25 * S),
      ...playing("B", T + 260 * S, T + 260.25 * S, T + 296.25 * S),
      [T + 300.25 * S, song("C", 250)],
    ];
    expect(isSkip(iso(T + 200 * S), iso(T + 300 * S), 200 * S)).toBe(0);
    const b = replay(polls).find((r) => r.id === "B")!;
    expect(b.verdict).toBe("commit");
  });

  it("seed 70966, case 12 (shrunk): B (366 s) paused 114 s at its start, then 97 s playing; current 211 s, isSkip 0", () => {
    // prettier-ignore
    const rows: [number, string | null][] = [[0,"E play 0/703"],[953,"B pause 0/366000"],[6953,"B pause 0/366000"],[12953,"B pause 0/366000"],[18953,"B pause 0/366000"],[24953,"B pause 0/366000"],[30953,"B pause 0/366000"],[36953,"B pause 0/366000"],[42953,"B pause 0/366000"],[48953,"B pause 0/366000"],[54953,"B pause 0/366000"],[60953,"B pause 0/366000"],[66953,"B pause 0/366000"],[72953,"B pause 0/366000"],[78953,"B pause 0/366000"],[84953,"B pause 0/366000"],[90953,"B pause 0/366000"],[96953,"B pause 0/366000"],[102953,"B pause 0/366000"],[108953,"B pause 0/366000"],[114953,"B play 250/366000"],[120953,"B play 6250/366000"],[126953,"B play 12250/366000"],[132953,"B play 18250/366000"],[138953,"B play 24250/366000"],[144953,"B play 30250/366000"],[150953,"B play 36250/366000"],[156953,"B play 42250/366000"],[162953,"B play 48250/366000"],[168953,"B play 54250/366000"],[174953,"B play 60250/366000"],[180953,"B play 66250/366000"],[186953,"B play 72250/366000"],[192953,"B play 78250/366000"],[198953,"B play 84250/366000"],[204953,"B play 90250/366000"],[210953,"B play 96250/366000"],[216953,"D play 5250/7000"],[219553,null]];
    expect(isSkip(iso(T + 703), iso(T + 211_703), 366_000)).toBe(0);
    expect(replay(literal(rows)).find((r) => r.id === "B")!.verdict).toBe("commit");
  });
});
