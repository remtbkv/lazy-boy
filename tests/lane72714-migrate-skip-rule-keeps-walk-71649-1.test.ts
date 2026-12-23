// Lane 72714, finding 71649-1, decided under Rem's Dec 18, 2026, 2:31 PM rule ("I don't care what you do with
// like how you store the history, as long as like it's still displayed the same way and it performs the same, if
// not faster"): scripts/migrate-skip-rule.mjs --apply keeps writing the all-time totals without throughId. Both
// options that would save the one chain walk after the script (delete alltime_stats, or write throughId) erase the
// signal reopenAfterOlderBuild reads, so a listened_ms a build without P2 left off the chain would stay wrong and
// Home's all-time hours with it. This pins the walk: the scenario below fails with either option.
// Real: the script as a child process on this file's throwaway store (tests/setup.ts), recordPlays for the fixture.
import { beforeEach, describe, expect, it } from "vitest";
import { listenedMs } from "@/lib/skip-rule";
import { ownerStore } from "./owner-store";
import { play, q, runScript } from "./lane8112-helpers";

const owner = ownerStore();
const D = "2026-07-30";
const A = `${D}T10:00:00.000Z`;
const B = `${D}T10:03:20.000Z`; // 200 s after A: a full listen, counted in the all-time hours
const listened = async (id: string) => (await q("SELECT listened_ms FROM plays WHERE track_id = ?", [id]))[0]?.listened_ms;

beforeEach(async () => {
  await owner.recomputeAllTimeStats(); // creates the schema
  for (const t of ["plays", "playlist_tracks", "playlists"]) await q(`DELETE FROM ${t}`);
  await q("DELETE FROM meta WHERE key IN ('alltime_stats', 'alltime_at', 'alltime_dirty', 'home_payload')");
});

describe("71649-1: migrate-skip-rule --apply leaves the older-build signal for the chain walk", () => {
  it("an off-chain listened_ms an older build left is repaired by the recompute after --apply", async () => {
    await owner.recordPlays([play("m1", A, 200_000)]);
    await owner.recordPlays([play("m2", B, 200_000)]);
    await owner.recomputeAllTimeStats();
    const chain = listenedMs(A, B, 200_000);
    expect(await listened("m2")).toBe(chain);
    // A build without P2 ran: it re-ruled a verdict alone and wrote totals with no throughId.
    await q("UPDATE plays SET listened_ms = ? WHERE track_id = 'm2'", [chain + 7_000]);
    await q("UPDATE plays SET skipped = 1 WHERE track_id = 'm1'"); // an old verdict for the script to re-rule
    await q("UPDATE meta SET value = json_remove(value, '$.throughId') WHERE key = 'alltime_stats'");

    const apply = runScript("migrate-skip-rule.mjs", ["--apply"], { db: false });
    expect(apply.status, apply.out).toBe(0);
    expect(apply.out).toContain("applied: 1 verdicts written");

    const stats = await owner.recomputeAllTimeStats();
    expect(await listened("m2")).toBe(chain);
    expect(stats.durationMs).toBe(listenedMs(null, A, 200_000) + chain);
  }, 60_000);
});
