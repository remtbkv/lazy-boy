// Lane 70240 (finding 70209-6, ported from lane 70209's audit): migrate-skip-rule.mjs must refuse
// to write when the history no longer looks like END stamps (skip-rule.ts playedAtConvention: 20+
// close pairs whose gap matches the EARLIER play's length more often than the later one's). Its
// own file, so the inverted history is the whole store. The control runs on the empty
// store, where there is nothing to refuse.
import { beforeEach, describe, expect, it } from "vitest";
import { ownerStore } from "./owner-store";
import { play, q, runScript } from "./lane8112-helpers";

const owner = ownerStore();

// Each case starts from an empty history, so the control holds in any order (finding 70408-1,
// lane 70450): the plays and playlists the scripts read, and the meta keys they read or write
// past the four open keys. The schema is created first, as the controls do.
beforeEach(async () => {
  await owner.recomputeAllTimeStats();
  for (const t of ["plays", "playlist_tracks", "playlists"]) await q(`DELETE FROM ${t}`);
  await q("DELETE FROM meta WHERE key IN ('alltime_stats', 'alltime_at', 'home_payload')");
});

describe("migrate-skip-rule refusal (lane 70240)", () => {
  it("control: an empty history has no close pairs and is not refused", async () => {
    await owner.recomputeAllTimeStats(); // creates the schema; no plays
    const r = runScript("migrate-skip-rule.mjs", [], { db: false });
    expect(r.out).toMatch(/0 close pairs: gap matches the LATER play 0, the EARLIER 0/);
    expect(r.out).not.toContain("REFUSING");
    expect(r.status, r.out).toBe(0);
  }, 60_000);

  it("refuses --apply on a history stamped at play START, and writes nothing", async () => {
    // Alternate 100 s and 200 s songs, each stamped one EARLIER song-length after the last:
    // every gap matches the earlier play, none the later one (22 plays, 21 pairs).
    let t = Date.parse("2026-08-01T10:00:00.000Z");
    let prev = 0;
    for (let i = 0; i < 22; i++) {
      const dur = i % 2 === 0 ? 100_000 : 200_000;
      t += prev;
      await owner.recordPlays([play(i % 2 === 0 ? "a" : "b", new Date(t).toISOString(), dur)]);
      prev = dur;
    }
    await q("UPDATE plays SET skipped = NULL");
    const r = runScript("migrate-skip-rule.mjs", ["--apply"], { db: false });
    expect(r.out).toMatch(/gap matches the LATER play 0, the EARLIER 21/);
    expect(r.out).toContain("REFUSING");
    expect(r.status, r.out).toBe(1);
    expect((await q("SELECT COUNT(*) AS n FROM plays WHERE skipped IS NOT NULL"))[0].n).toBe(0);
  }, 60_000);
});
