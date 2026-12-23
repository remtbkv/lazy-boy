// 70144-4: the handoff mint added one play AND the song's run to today's card, but the
// reconciling refresh rebuilt the card from the server's and re-added only the COUNT of the
// provisionals it re-applied (den-home.tsx doRefresh: `plays: r.daily[0].plays +
// bump.remaining.length`). The song-change refresh usually lands before Spotify lists the play,
// so the card went 10 plays/1,800 s -> 11/1,990 s at the mint -> 11/1,800 s at the refresh ->
// 1,990 s again once listed. The provisional now carries its run (`runMs`), and bumpToday adds
// count and run together at both the mint and the refresh. Modelled after lane 70144's
// lane70144-checks-optimistic-play.test.ts (its 70144-4 block).
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import * as op from "@/lib/optimistic-play";
import { reconcilePlays, songPlays, type PlayRow, type Provisional } from "@/lib/optimistic-play";

const DAY = "2026-12-10";
const T = Date.parse("2026-12-10T15:00:00Z");
type Card = { day: string; plays: number; durationMs: number };
const bumpToday = (daily: Card[], provs: Provisional[]): Card[] =>
  (op as unknown as { bumpToday: (d: Card[], p: Provisional[]) => Card[] }).bumpToday(daily, provs);

const row = (name: string, plays: number, over: Partial<PlayRow> = {}): PlayRow => ({
  id: name,
  name,
  artist: "Artist",
  uri: `spotify:track:${name}`,
  album: null,
  albumImage: null,
  durationMs: 200_000,
  plays,
  lastPlayed: "2026-12-10T14:00:00.000Z",
  firstPlayed: "2026-12-10T10:00:00.000Z",
  source: null,
  ...over,
});
/** den-home's mint: the baseline is the song's count in the rows on screen; the run rides along. */
const mint = (view: PlayRow[], name: string, at: number, runMs: number): Provisional =>
  ({ row: row(name, 1), at, day: DAY, basePlays: songPlays(view, name, "Artist"), runMs }) as Provisional;

const server: Card[] = [
  { day: DAY, plays: 10, durationMs: 1_800_000 },
  { day: "2026-12-09", plays: 7, durationMs: 1_200_000 },
];

describe("70144-4: today's listened time between the mint and the store listing the play", () => {
  it("control: the store lists the play, so the refresh re-applies nothing and the card is the server's", () => {
    const p = mint([row("A", 2)], "A", T, 190_000);
    const out = reconcilePlays([row("A", 3)], [p], T + 4_000);
    expect(out.remaining).toEqual([]);
    const listed: Card[] = [{ day: DAY, plays: 11, durationMs: 1_990_000 }, server[1]];
    const card = out.remaining.length ? bumpToday(listed, out.remaining) : listed;
    expect(card[0]).toEqual({ day: DAY, plays: 11, durationMs: 1_990_000 });
  });

  it("a refresh before the store lists the play keeps the run the mint added: 11/1,990 s at both", () => {
    const p = mint([row("A", 2)], "A", T, 190_000);
    expect(p.runMs).toBe(190_000);
    const minted = bumpToday(server, [p]);
    expect(minted[0]).toEqual({ day: DAY, plays: 11, durationMs: 1_990_000 });
    const out = reconcilePlays([row("A", 2)], [p], T + 4_000);
    expect(out.remaining).toEqual([p]);
    const refreshed = bumpToday(server, out.remaining);
    expect(refreshed[0]).toEqual(minted[0]);
  });

  it("two unconfirmed provisionals add both plays and both runs; older cards are left as served", () => {
    const a = mint([row("A", 2)], "A", T, 190_000);
    const b = mint([row("A", 3)], "B", T + 200_000, 60_000);
    const out = bumpToday(server, [a, b]);
    expect(out[0]).toEqual({ day: DAY, plays: 12, durationMs: 2_050_000 });
    expect(out[1]).toBe(server[1]);
    expect(out).toHaveLength(2);
  });

  it("no provisionals or no cards: the strip comes back as given", () => {
    expect(bumpToday(server, [])).toBe(server);
    expect(bumpToday([], [mint([], "A", T, 190_000)])).toEqual([]);
  });

  it("den-home adds the run at the refresh through bumpToday, not the count alone", () => {
    const home = fs.readFileSync(path.join(process.cwd(), "src/app/(app)/home/den-home.tsx"), "utf8");
    expect(home).not.toContain("plays: r.daily[0].plays + bump.remaining.length");
    expect(home).toMatch(/bumpToday\(r\.daily, bump\.remaining\)/);
    expect(home).toMatch(/runMs: ran \?\? 0/);
  });
});
