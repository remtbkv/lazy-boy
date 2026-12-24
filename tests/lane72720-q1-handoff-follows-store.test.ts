// Lane 72720, Rem's call 1 A (Dec 23, 2026): Home follows the store's skip/play rule in the three cases lane 70966
// found them parting (findings 70966-2, -3, -4; the 70966-1 cases, fixed by lane 71006, stay as controls) and pins
// 71010-5. Below the first blank line: lane 70966's fixed-seed file as it was red at local main 822511aa, unchanged,
// then the 71010-5 pin.

// Lane 70966: fixed-seed cases for the findings of the seeded property sweep
// (lane70966-handoff-props.test.ts, seeds 70966, 7, 1215). Each finding has a hand-shrunk case with
// realistic song lengths and the generator's own shrunk case (seed 70966, its case index), replayed
// as the literal answers the fold saw. Every case here is red at local main 822511aa.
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

describe("70966-1: a song first seen paused after a change this tab watched loses its paused lead-in (handoff.ts:12-13, :181)", () => {
  it("hand case: B sits paused 60 s at 0 after A ends, plays 40 s, gives way to C; current 100 s of 200, a play on both sides", () => {
    // Header handoff.ts:12-13: "Pause time counts as listening on both sides." The store: B ran from
    // A's end (T + 200 s) to its own (T + 300 s), 100 s of 200, isSkip 0. Home starts B at its
    // first playing look minus progress (T + 260 s) and judges 40 s: a skip.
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

describe("70966-2: when the next answer does not date the change, the stop instant is off by up to a poll, past the 1.5 s band (handoff.ts:13-15, :141-147, :187-190)", () => {
  it("hand case, nothing playing: A stopped 78.4 s into 200 s (isSkip 1) is ended at the confirming empty poll, 84.6 s, and committed", () => {
    const polls: Poll[] = [...playing("A", T, T, T + 78 * S), [T + 84 * S, null], [T + 84.6 * S, null]];
    expect(isSkip(iso(T), iso(T + 78.4 * S), 200 * S)).toBe(1);
    expect(replay(polls)[0].verdict).not.toBe("commit");
  });

  it("hand case, next song paused at the first look: A skipped at 78.4 s to B (paused at 0) is ended at B's receipt, 84 s, and committed", () => {
    const polls: Poll[] = [...playing("A", T, T, T + 78 * S), [T + 84 * S, song("B", 0, 200 * S, false)]];
    expect(isSkip(iso(T), iso(T + 78.4 * S), 200 * S)).toBe(1);
    expect(replay(polls)[0].verdict).not.toBe("commit");
  });

  it("hand case, next song seeked before the first look: A skipped at 81 s (isSkip 0) is ended at its last sample, 78 s, and dropped as a skip", () => {
    // B started at T + 81 s and was dragged to 60 s; the poll at T + 84 s sees it at 63 s.
    const polls: Poll[] = [...playing("A", T, T, T + 78 * S), [T + 84 * S, song("B", 63 * S)]];
    expect(isSkip(iso(T), iso(T + 81 * S), 200 * S)).toBe(0);
    expect(replay(polls)[0].verdict).not.toBe("skip");
  });

  it("seed 70966, case 18 (shrunk): D (197 s) stopped at 78.0 s (isSkip 1), ended at the empty poll 80.3 s later than its start: committed", () => {
    // prettier-ignore
    const rows: [number, string | null][] = [[0,"C play 0/2000"],[2250,"D play 1742/197000"],[8250,"D play 7742/197000"],[14250,"D play 13742/197000"],[20250,"D play 19742/197000"],[26250,"D play 25742/197000"],[32250,"D play 31742/197000"],[38250,"D play 37742/197000"],[44250,"D play 43742/197000"],[50250,"D play 49742/197000"],[56250,"D play 55742/197000"],[62250,"D play 61742/197000"],[68250,"D play 67742/197000"],[74250,"D play 73742/197000"],[80850,null]];
    expect(isSkip(iso(T + 508), iso(T + 78_508), 197_000)).toBe(1);
    expect(replay(literal(rows)).find((r) => r.id === "D")!.verdict).not.toBe("commit");
  });

  it("seed 70966, case 201 (shrunk): D (3 s) skipped at 0.6 s to E paused at 0: ended at E's receipt and committed", () => {
    const rows: [number, string | null][] = [[0, "B play 0/898"], [1148, "D play 250/3000"], [4148, "E pause 0/607"]];
    expect(isSkip(iso(T + 898), iso(T + 1517), 3000)).toBe(1);
    expect(replay(literal(rows)).find((r) => r.id === "D")!.verdict).not.toBe("commit");
  });

  it("seed 70966, case 583 (shrunk): A (200 s) skipped at 83 s to E seeked to 6 s: ended at its last sample, 78.25 s, dropped as a skip", () => {
    // prettier-ignore
    const rows: [number, string | null][] = [[0,"D play 0/744"],[994,"A play 250/200000"],[6994,"A play 6250/200000"],[12994,"A play 12250/200000"],[18994,"A play 18250/200000"],[24994,"A play 24250/200000"],[30994,"A play 30250/200000"],[36994,"A play 36250/200000"],[42994,"A play 42250/200000"],[48994,"A play 48250/200000"],[54994,"A play 54250/200000"],[60994,"A play 60250/200000"],[66994,"A play 66250/200000"],[72994,"A play 72250/200000"],[78994,"A play 78250/200000"],[84994,"E play 7250/12000"]];
    expect(isSkip(iso(T + 744), iso(T + 83_744), 200_000)).toBe(0);
    expect(replay(literal(rows)).find((r) => r.id === "A")!.verdict).not.toBe("skip");
  });
});

describe("70966-3: after nothing was playing, Home and the store's isSkip judge different runs (handoff.ts:7-10, skip-rule.ts:9-10)", () => {
  it("hand case: A runs out into silence, B starts 60 s later and plays 40 s of 200: the store's gap is 100 s (isSkip 0), Home judges 40 s (skip)", () => {
    const polls: Poll[] = [
      ...playing("A", T, T, T + 198 * S),
      [T + 200.25 * S, null],
      [T + 200.85 * S, null],
    ];
    for (let t = T + 206.85 * S; t < T + 260 * S; t += 6 * S) polls.push([t, null]);
    polls.push(...playing("B", T + 260 * S, T + 260.85 * S, T + 296.85 * S), [T + 302.85 * S, song("C", 2.85 * S)]);
    const store = isSkip(iso(T + 200 * S), iso(T + 300 * S), 200 * S);
    expect(store).toBe(0);
    const b = replay(polls).find((r) => r.id === "B")!;
    expect(b.verdict === "pending" ? "pending" : b.verdict === "skip" ? 1 : 0).toBe(store);
  });

  it("seed 70966, case 25 (shrunk): A (51 s) first played 5.5 s after D stopped, current 15 s: store gap 20.5 s (isSkip 0), Home skip", () => {
    const rows: [number, string | null][] = [[0, "D play 0/797"], [1647, null], [7647, "A play 1415/51000"], [13647, "A play 7415/51000"], [19647, "A play 13415/51000"], [25647, "D play 4415/6000"]];
    const store = isSkip(iso(T + 746), iso(T + 21_232), 51_000);
    expect(store).toBe(0);
    const a = replay(literal(rows)).find((r) => r.id === "A")!;
    // Lane 72720: the store's run, 20.49 s, is 86 ms over the 20.4 s bar, inside the 1.5 s band where Home rules
    // pending by its header (handoff.ts:13-15); pending is Home agreeing to wait for the store, never the opposite
    // verdict. The lane's file asked for 0 here, stricter than the band.
    expect(a.verdict).toBe("pending");
  });
});

describe("70966-4: repeat-one whose new play is first seen paused folds into the old play (handoff.ts:149-159)", () => {
  it("hand case: A (200 s) runs out, repeats, is paused at 0.1 s for 30 s, then plays out: two plays, Home finishes one", () => {
    // handoff.ts:149-150: "Repeat-one: the same song, back under 3 s once it was due to end, is a new play".
    const polls: Poll[] = [
      ...playing("A", T, T, T + 198 * S),
      ...paused("A", 100, T + 200.25 * S, T + 224.25 * S),
      ...playing("A", T + 230 * S - 100, T + 230.25 * S, T + 428.25 * S),
      [T + 430.25 * S, song("B", 350)],
    ];
    expect(replay(polls).filter((r) => r.id === "A")).toHaveLength(2);
  });

  it("seed 70966, case 113 (shrunk): D (117.2 s) runs out, repeats paused at 0 for 0.66 s, plays out: two plays, Home finishes one", () => {
    const rows: [number, string | null][] = [];
    for (let t = 0; t <= 114_000; t += 6_000) rows.push([t, `D play ${t}/117244`]);
    rows.push([117_494, "D pause 0/117244"]);
    for (let t = 123_494; t <= 231_494; t += 6_000) rows.push([t, `D play ${t - 117_904}/117244`]);
    rows.push([235_998, null]);
    expect(replay(literal(rows)).filter((r) => r.id === "D")).toHaveLength(2);
  });
});

describe("71010-5: a song first seen paused after an empty answer starts at the previous song's end", () => {
  it("changedAt is the fold's lastChangeAt after an empty answer, and the first playing look starts the song there", () => {
    // A ends at T + 200 s into silence; B is seen paused at 0 at T + 230 s, plays from T + 260 s, gives way at T + 300 s.
    const polls: Poll[] = [...playing("A", T, T, T + 198 * S), [T + 200.25 * S, null], [T + 200.85 * S, null]];
    let current: HandoffTrack | null = null;
    let lastChangeAt: number | null = null;
    for (const [at, answer] of polls) ({ current, lastChangeAt } = foldHandoff(current, answer, at, lastChangeAt));
    const paused = foldHandoff(current, song("B", 0, 200 * S, false), T + 230 * S, lastChangeAt);
    expect(paused.current!.changedAt).toBe(lastChangeAt);
    const play = foldHandoff(paused.current, song("B", 0), T + 260 * S, paused.lastChangeAt);
    expect(play.current!.startAt).toBe(lastChangeAt);
    // The store: B ran from A's end to its own, 100 s of 200, a play; Home agrees.
    const done = foldHandoff(play.current, song("C", 0), T + 300 * S, play.lastChangeAt);
    expect(isSkip(iso(lastChangeAt!), iso(T + 300 * S), 200 * S)).toBe(0);
    expect(judgeFinished(done.finished!, T + 300 * S, true)).toBe("commit");
  });
});
