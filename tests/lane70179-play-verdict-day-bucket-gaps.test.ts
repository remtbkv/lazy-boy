// Lane 70179, findings 70126-1 to 70126-6 (audit lane 70126, hand mutants over skip-rule.ts,
// history-days.ts, history-patch.ts and handoff.ts): the mutants that survived every existing test,
// each pinned by a known answer the code's own comments state. Each case passes at main and fails
// on the mutant named in its title (the audit's lane70126-mutant-gaps.test.ts, its S2 case left out:
// tests/adversarial/skip-and-hostile.test.ts already kills that mutant). "control" passes on D1's
// mutant and fails if buildDays stops honoring an explicit offset.
// Pure functions: no store, no fetch, no Spotify.
import { afterEach, describe, expect, it, vi } from "vitest";
import { listenedMs, playedAtConvention, CONVENTION_MIN_PAIRS } from "@/lib/skip-rule";
import { buildDays, type HistoryPayload } from "@/lib/history-days";
import { patchHistoryPayload, type HistoryPayloadShape, type NewPlayRow } from "@/lib/history-patch";
import { foldHandoff, handoffRun, judgeFinished, type HandoffAnswer, type HandoffTrack } from "@/lib/handoff";

const T0 = Date.parse("2026-07-01T10:00:00.000Z");
const at = (offMs: number) => new Date(T0 + offMs).toISOString();

describe("skip-rule.ts", () => {
  it("S9: a play that ran exactly 5 s counts its 5 s ('under 5 s counts zero')", () => {
    expect(listenedMs(at(0), at(5_000), 180_000)).toBe(5_000);
  });

  it("S13: a pair exactly 20 min apart still counts toward the convention check", () => {
    const rows = [
      { playedAt: at(0), durationMs: 1_200_000 },
      { playedAt: at(1_200_000), durationMs: 1_200_000 },
    ];
    expect(playedAtConvention(rows)).toEqual({ pairs: 1, later: 1, earlier: 1, inverted: false });
  });

  it("S15: a tie between earlier and later is not an inversion ('If the earlier share ever overtakes')", () => {
    // Equal-length songs back to back: every gap matches both durations.
    const rows = Array.from({ length: CONVENTION_MIN_PAIRS + 1 }, (_, i) => ({
      playedAt: at(i * 200_000),
      durationMs: 200_000,
    }));
    expect(playedAtConvention(rows)).toEqual({
      pairs: CONVENTION_MIN_PAIRS,
      later: CONVENTION_MIN_PAIRS,
      earlier: CONVENTION_MIN_PAIRS,
      inverted: false,
    });
  });
});

describe("history-days.ts", () => {
  afterEach(() => vi.restoreAllMocks());
  const MIN = (s: string) => Math.floor(Date.parse(s) / 60000);
  const payload = (over: Partial<HistoryPayload>): HistoryPayload => ({
    images: ["img0"],
    albums: ["alb0"],
    sources: ["Playlist A"],
    tracks: [["Song", "Artist", 0, 0, 180_000]],
    plays: [],
    ...over,
  });

  it("D1: with no offset argument (den-home.tsx:325) a play buckets on the RUNTIME's local day", () => {
    // New York in winter: getTimezoneOffset() is +300, i.e. UTC−5 → 03:30Z is 22:30 the day before.
    vi.spyOn(Date.prototype, "getTimezoneOffset").mockReturnValue(300);
    const d = buildDays(payload({ plays: [[0, MIN("2026-12-10T03:30:00Z"), 0]] }));
    expect([...d.rows.keys()]).toEqual(["2026-12-09"]);
    expect(d.newest).toBe("2026-12-09");
  });

  it("control: an explicit offset argument wins over the runtime's (every other buildDays caller)", () => {
    vi.spyOn(Date.prototype, "getTimezoneOffset").mockReturnValue(300);
    const d = buildDays(payload({ plays: [[0, MIN("2026-12-10T03:30:00Z"), 0]] }), 0);
    expect([...d.rows.keys()]).toEqual(["2026-12-10"]);
    expect(d.newest).toBe("2026-12-10");
  });

  it("D7: a per-play row shows the album at interner slot 0", () => {
    const d = buildDays(payload({ plays: [[0, MIN("2026-08-10T12:00:00Z"), 0]] }), 0);
    expect(d.playRows.get("2026-08-10")![0].album).toBe("alb0");
  });

  it("D11: a day row shows the source at interner slot 0", () => {
    const d = buildDays(payload({ plays: [[0, MIN("2026-08-10T12:00:00Z"), 0]] }), 0);
    expect(d.rows.get("2026-08-10")![0].source).toBe("Playlist A");
  });
});

describe("history-patch.ts", () => {
  const MIN = (s: string) => Math.floor(Date.parse(s) / 60000);
  const row = (over: Partial<NewPlayRow>): NewPlayRow => ({
    name: "Song",
    artist: "Artist",
    album: "Album",
    albumImage: "img",
    durationMs: 200_000,
    lastPlayed: "2026-08-20T12:00:45.000Z",
    source: "Gym",
    ...over,
  });
  const held = (): HistoryPayloadShape => ({
    images: ["img"],
    albums: ["Album"],
    sources: ["Gym"],
    tracks: [["Song", "Artist", 0, 0, 200_000]],
    // The server's minute is floor(played_at / 60 s) (db.ts:2361).
    plays: [[0, MIN("2026-08-20T12:00:45.000Z"), 0]],
  });

  it("P4: re-delivering a held play that ended 45 s into its minute adds nothing", () => {
    const out = patchHistoryPayload(held(), [row({})]);
    expect(out.plays).toHaveLength(1);
  });

  it("P8: a delta play in the payload head's minute goes in front of it (newest-first)", () => {
    const out = patchHistoryPayload(held(), [row({ name: "Other", lastPlayed: "2026-08-20T12:00:58.000Z" })]);
    expect(out.plays.map(([t]) => out.tracks[t][0])).toEqual(["Other", "Song"]);
  });

  it("P11: a song new to the payload keeps its duration", () => {
    const out = patchHistoryPayload(held(), [row({ name: "New", durationMs: 123_000, lastPlayed: "2026-08-20T12:05:00.000Z" })]);
    expect(out.tracks.find(([n]) => n === "New")![4]).toBe(123_000);
  });
});

describe("handoff.ts", () => {
  const S = 1_000;
  const T = 1_000_000_000;
  const song = (
    id: string,
    progressMs: number,
    durationMs = 200 * S,
    isPlaying = true,
    extra: Partial<NonNullable<HandoffAnswer>> = {},
  ): HandoffAnswer => ({
    track: { id, title: id, artist: "x", albumImage: null },
    isPlaying,
    progressMs,
    durationMs,
    context: null,
    ...extra,
  });
  type Poll = [at: number, answer: HandoffAnswer];
  function fold(polls: Poll[]) {
    let current: HandoffTrack | null = null;
    let lastChangeAt: number | null = null;
    const out: { id: string; verdict: string; ran: number | null }[] = [];
    for (const [t, answer] of polls) {
      const f = foldHandoff(current, answer, t, lastChangeAt);
      current = f.current;
      lastChangeAt = f.lastChangeAt;
      if (f.finished) {
        const { p, endedAt } = f.finished;
        const ran = p.startAt === null ? null : Math.round(handoffRun({ startAt: p.startAt, durationMs: p.durationMs }, endedAt) / S);
        out.push({ id: p.id, verdict: judgeFinished(f.finished, t, true), ran });
      }
    }
    return { out, current };
  }
  const playing = (id: string, startAt: number, from: number, to: number, step = 6 * S): Poll[] => {
    const polls: Poll[] = [];
    for (let t = from; t <= to; t += step) polls.push([t, song(id, t - startAt)]);
    return polls;
  };

  it("H4: handoffRun caps the run at the song (den-home.tsx:1005 adds it to today's listened time)", () => {
    expect(handoffRun({ startAt: T, durationMs: 180 * S }, T + 3_600 * S)).toBe(180 * S);
  });

  it("H14: paused, then 'previous' after a long silence, is a seek, not repeat-one (review 0156 L-a)", () => {
    const polls: Poll[] = [
      ...playing("A", T, T, T + 150 * S),
      [T + 156 * S, song("A", 152 * S, 200 * S, false)],
      [T + 260 * S, song("A", 500)],
    ];
    expect(fold(polls).out).toEqual([]);
  });

  it("H15: repeat-one whose first look lands 0.2 s before the old predicted end is still a new play", () => {
    const polls: Poll[] = [...playing("A", T, T, T + 198 * S), [T + 199.8 * S, song("A", 300)]];
    expect(fold(polls).out).toEqual([{ id: "A", verdict: "commit", ran: 200 }]);
  });

  it("H16: back exactly 3 s in is not 'under 3 s': a seek", () => {
    const polls: Poll[] = [...playing("A", T, T, T + 198 * S), [T + 203 * S, song("A", 3 * S)]];
    expect(fold(polls).out).toEqual([]);
  });

  it("H17: a context name that arrives on a later answer becomes the row's From", () => {
    const polls: Poll[] = [
      [T, song("A", 1 * S)],
      [T + 6 * S, song("A", 7 * S, 200 * S, true, { context: { name: "Gym" } })],
    ];
    expect(fold(polls).current?.source).toBe("Gym");
  });

  it("H18: a song that turns private mid-play mints nothing", () => {
    const polls: Poll[] = [
      [T, song("A", 1 * S)],
      [T + 6 * S, song("A", 7 * S, 200 * S, true, { privateSession: true })],
      ...playing("A", T, T + 12 * S, T + 198 * S),
      [T + 202 * S, song("B", 2 * S)],
    ];
    expect(fold(polls).out).toEqual([{ id: "A", verdict: "private", ran: 200 }]);
  });

  it("H21: a seek back does not re-date the start; 129 s of 200 is a listen, as the store rules it", () => {
    const polls: Poll[] = [...playing("A", T, T, T + 96 * S)];
    // Seeked back to 6 s at T + 100 s, then listened on, then skipped at T + 129 s.
    for (let t = T + 102 * S; t <= T + 126 * S; t += 6 * S) polls.push([t, song("A", t - (T + 94 * S))]);
    polls.push([T + 130 * S, song("B", 1 * S)]);
    expect(fold(polls).out[0]).toEqual({ id: "A", verdict: "commit", ran: 129 });
  });

  it("H22: a song first seen paused cannot start before the previous song stopped", () => {
    // A plays; the user skips to B, drags it to 60 s and pauses, all inside one poll gap;
    // resumes; skips B at T + 134 s. The store: B ran from A's end (T + 96 s) to T + 134 s, 19%.
    const polls: Poll[] = [
      ...playing("A", T, T, T + 96 * S),
      [T + 102 * S, song("B", 60 * S, 200 * S, false)],
      [T + 108 * S, song("B", 61 * S)],
      [T + 135 * S, song("C", 1 * S)],
    ];
    expect(fold(polls).out.find((r) => r.id === "B")).toEqual({ id: "B", verdict: "skip", ran: 38 });
  });

  it("H24: a song first seen paused starts with no credit (maxProgress 0)", () => {
    const { current } = fold([[T, song("A", 150 * S, 200 * S, false)]]);
    expect(current?.maxProgress).toBe(0);
  });
});
