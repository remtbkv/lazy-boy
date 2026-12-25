// Lane 72720, Rem's call 21 A (finding 70912-1, lane 70912's shrunk case P4-unwatched, seed 4242 case 1): a play that
// ends while Home shows a search or an earlier day is never minted; the refresh patches it into the history payload
// but not into today's rows on screen. The next play of the song used to take its baseline from the screen (2), so the
// server's listing of the unwatched play (3) confirmed the new provisional and the song showed 3, not 4. The mint now
// counts from the server's last answer (optimistic-play.ts mintBase, den-home's mint).
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { addPlay, mergeSongsMax, mintBase, reconcilePlays, songPlays, type PlayRow, type Provisional } from "@/lib/optimistic-play";

const T0 = Date.parse("2026-12-14T13:00:00.000Z");
const row = (plays: number, at: number, over: Partial<PlayRow> = {}): PlayRow => ({
  id: "t1",
  name: "Song",
  artist: "Artist",
  uri: "spotify:track:t1",
  album: null,
  albumImage: null,
  durationMs: 200_000,
  plays,
  lastPlayed: new Date(at).toISOString(),
  firstPlayed: new Date(T0 - 3_600_000).toISOString(),
  source: null,
  ...over,
});
/** den-home's mint: the baseline and the rows from mintBase, merged per song, then addPlay. */
function mint(screen: PlayRow[], server: PlayRow[] | null, provs: Provisional[], at: number) {
  const base = mintBase(screen, server, provs, "Song", "Artist", at);
  const r = row(1, at);
  return {
    view: addPlay(base.rows ? mergeSongsMax(screen, base.rows) : screen, r),
    provs: [...provs, { row: r, at, day: "2026-12-14", basePlays: base.basePlays, runMs: 180_000 }],
  };
}

describe("72720 Q21: the mint counts from the server's last answer", () => {
  it("70912-1: the screen at 2, the server's answer at 3: the song shows 4 at once and after the refresh", () => {
    const screen = [row(2, T0 - 600_000)];
    const server = [row(3, T0 - 2_000)]; // the unwatched play, patched into the payload during a search
    const { view, provs } = mint(screen, server, [], T0);
    expect(songPlays(view, "Song", "Artist")).toBe(4);
    expect(provs[0].basePlays).toBe(3);
    // The refresh brings the server's 3: the watched play is not listed yet, so it stays.
    const out = reconcilePlays(server, provs, T0 + 5_000);
    expect(songPlays(out.rows, "Song", "Artist")).toBe(4);
    expect(out.remaining).toHaveLength(1);
    // The store lists it: 4, confirmed.
    const listed = reconcilePlays([row(4, T0 + 60_000)], provs, T0 + 65_000);
    expect(songPlays(listed.rows, "Song", "Artist")).toBe(4);
    expect(listed.remaining).toHaveLength(0);
  });

  it("a provisional the server already lists is not counted twice", () => {
    // The screen shows 3: the server's 2 plus this tab's earlier play, which the payload now lists (3).
    const earlier: Provisional = { row: row(1, T0 - 200_000), at: T0 - 200_000, day: "2026-12-14", basePlays: 2, runMs: 1 };
    const screen = [row(3, T0 - 200_000)];
    const base = mintBase(screen, [row(3, T0 - 200_000)], [earlier], "Song", "Artist", T0);
    expect(base).toEqual({ rows: null, basePlays: 3 });
  });

  it("the screen ahead of the payload (a payload not yet patched) keeps the screen", () => {
    const base = mintBase([row(3, T0 - 1_000)], [row(2, T0 - 600_000)], [], "Song", "Artist", T0);
    expect(base).toEqual({ rows: null, basePlays: 3 });
  });

  it("no payload yet: the screen, as before", () => {
    expect(mintBase([row(2, T0)], null, [], "Song", "Artist", T0)).toEqual({ rows: null, basePlays: 2 });
  });

  it("den-home mints through mintBase with today's rows out of the payload", () => {
    const src = fs.readFileSync(path.resolve(__dirname, "..", "src/app/(app)/home/den-home.tsx"), "utf8");
    // Lane 72755: the day's first song opens Today, whose rows on screen are none yet.
    expect(src).toMatch(/const base = mintBase\(\s*opens \? \[\] : tracks,\s*memoryDays\?\.rows\.get\(localToday\) \?\? null,/);
    // Lane 72733 (review item 5): the server's rows merge per song, never replace the list.
    expect(src).toMatch(/addPlay\(base\.rows \? mergeSongsMax\(ts, base\.rows\) : ts, row\)/);
  });
});
