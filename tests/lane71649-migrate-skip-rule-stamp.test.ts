// Lane 71649, finding 71542-2. scripts/migrate-skip-rule.mjs --apply wrote meta.alltime_at, the
// stamp only a build without P2 gates its all-time recompute on (this build deletes it at each
// recompute, db.ts recomputeAllTimeStats), and did not mark the totals stale. It now writes no
// alltime_at and sets meta.alltime_dirty with the SQL scripts/import-tail.mjs uses, so the next
// tick recomputes the totals from the stored columns.
// Real: the script as a child process on this file's throwaway store (tests/setup.ts, a file
// under TMPDIR), recordPlays for the fixture. No real store, no network URL.
import { beforeEach, describe, expect, it } from "vitest";
import { ownerStore } from "./owner-store";
import { play, q, runScript } from "./lane8112-helpers";

const owner = ownerStore();
const D = "2026-07-30";
const meta = async (key: string) => (await q("SELECT value FROM meta WHERE key = ?", [key]))[0]?.value ?? null;

beforeEach(async () => {
  await owner.recomputeAllTimeStats(); // creates the schema
  for (const t of ["plays", "playlist_tracks", "playlists"]) await q(`DELETE FROM ${t}`);
  await q("DELETE FROM meta WHERE key IN ('alltime_stats', 'alltime_at', 'alltime_dirty', 'home_payload')");
});

describe("71649: migrate-skip-rule --apply marks the totals stale and writes no alltime_at", () => {
  it("--apply: no alltime_at row, alltime_dirty = '1'", async () => {
    await owner.recordPlays([play("m1", `${D}T10:00:00.000Z`, 200_000)]);
    await owner.recordPlays([play("m2", `${D}T10:00:30.000Z`, 200_000)]);
    await owner.recomputeAllTimeStats();
    await q("UPDATE plays SET skipped = 1 WHERE track_id = 'm1'"); // an old verdict to re-rule
    await q("DELETE FROM meta WHERE key IN ('alltime_at', 'alltime_dirty')");

    const apply = runScript("migrate-skip-rule.mjs", ["--apply"], { db: false });
    expect(apply.status, apply.out).toBe(0);
    expect(apply.out).toContain("applied: 1 verdicts written; re-read disagreements: 0");
    expect(await meta("alltime_at")).toBeNull();
    expect(await meta("alltime_dirty")).toBe("1");
  }, 60_000);

  it("control: the dry run writes neither key", async () => {
    await owner.recordPlays([play("m1", `${D}T10:00:00.000Z`, 200_000)]);
    await owner.recomputeAllTimeStats();
    await q("UPDATE plays SET skipped = 1 WHERE track_id = 'm1'");
    await q("DELETE FROM meta WHERE key IN ('alltime_at', 'alltime_dirty')");

    const dry = runScript("migrate-skip-rule.mjs", [], { db: false });
    expect(dry.status, dry.out).toBe(0);
    expect(dry.out).toMatch(/verdicts to write\s+1 /);
    expect(await meta("alltime_at")).toBeNull();
    expect(await meta("alltime_dirty")).toBeNull();
  }, 60_000);
});
