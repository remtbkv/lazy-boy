// Lane 70189 (review of lane 70182, d63d879): the optimistic-play.ts header paragraph d63d879
// rewrote still states the confirmation rule the code dropped. Its lines 7-8 read "confirmed (a
// server row for the same song, played at/after the provisional time minus a grace window)",
// but reconcilePlays confirms on the song's today count rising above `basePlays`, and the
// Provisional docstring in the same file says that count baseline "replaced a timestamp grace
// window". Lane 70182 named this drift in its REPORT and left it (out of its brief). Red at main
// 6a49ed7; the control holds the rule the header should state.
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { reconcilePlays, type PlayRow, type Provisional } from "@/lib/optimistic-play";

const header = () => {
  const text = fs.readFileSync(path.join(process.cwd(), "src/lib/optimistic-play.ts"), "utf8");
  return text.slice(0, text.indexOf("export type PlayRow"));
};

const row = (plays: number, lastPlayed: string): PlayRow => ({
  id: "a", name: "Song A", artist: "Artist", uri: "spotify:track:a", album: null, albumImage: null,
  durationMs: 200_000, plays, lastPlayed, firstPlayed: lastPlayed, source: null,
});

describe("70189: optimistic-play.ts header states the confirmation rule the code applies", () => {
  it("control: a server row played BEFORE the provisional still confirms it once the count rises", () => {
    const at = Date.parse("2026-12-10T15:00:00Z");
    const p = { row: row(1, "2026-12-10T15:00:00.000Z"), at, day: "2026-12-10", basePlays: 2, runMs: 1 } as Provisional;
    // played_at an hour before the mint: a grace-window rule would not confirm it.
    const out = reconcilePlays([row(3, "2026-12-10T14:00:00.000Z")], [p], at + 4_000);
    expect(out.remaining).toEqual([]);
  });

  it("the header does not describe confirmation as a timestamp grace window", () => {
    expect(header()).not.toMatch(/minus a grace\s+(\/\/\s+)?window/);
  });
});
