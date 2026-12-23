// Lane 70240 (finding 70209-6, ported from lane 70209's audit): scripts/migrate-skip-rule.mjs had
// no test past its --user check. It runs here as a child process on this file's throwaway store:
// verdicts the app's own recordPlays ruled are scrambled, then the dry run must write nothing,
// --apply must restore exactly the app's verdicts and all-time totals, and a second --apply must
// find nothing to do. The control runs on the empty store, and checks only what every
// branch prints.
import { beforeEach, describe, expect, it } from "vitest";
import { ownerStore } from "./owner-store";
import { play, q, runScript, verifyLine } from "./lane8112-helpers";

const owner = ownerStore();

// Each case starts from an empty history, so the control holds in any order (finding 70408-1,
// lane 70450): the plays and playlists the scripts read, and the meta keys they read or write
// past the four open keys. The schema is created first, as the controls do.
beforeEach(async () => {
  await owner.recomputeAllTimeStats();
  for (const t of ["plays", "playlist_tracks", "playlists"]) await q(`DELETE FROM ${t}`);
  await q("DELETE FROM meta WHERE key IN ('alltime_stats', 'alltime_at', 'home_payload')");
});
const D = "2026-07-30";

const verdicts = async () =>
  (await q("SELECT track_id AS t, skipped AS s FROM plays WHERE context_type IS NULL ORDER BY played_at")).map(
    (r) => `${r.t}:${r.s}`,
  );
const meta = async (key: string) => (await q("SELECT value FROM meta WHERE key = ?", [key]))[0]?.value ?? null;

describe("migrate-skip-rule (lane 70240)", () => {
  it("control: on an empty history it finds no plays and nothing to write", async () => {
    await owner.recomputeAllTimeStats(); // creates the schema; no plays
    const r = runScript("migrate-skip-rule.mjs", [], { db: false });
    expect(r.status, r.out).toBe(0);
    expect(r.out).toMatch(/plays \(non-backfill\)\s+0\n/);
    expect(r.out).toMatch(/verdicts to write\s+0 /);
  }, 60_000);

  it("dry run writes nothing; --apply restores the app's verdicts and totals; a re-run is a no-op", async () => {
    await owner.recordPlays([play("m1", `${D}T10:00:00.000Z`, 200_000)]);
    await owner.recordPlays([play("m2", `${D}T10:00:30.000Z`, 200_000)]); // ran 30 s of 200: a skip
    await owner.recordPlays([play("m3", `${D}T10:04:00.000Z`, 200_000)]);
    await q("INSERT INTO plays (track_id, played_at, context_type, ctx_orphan) VALUES ('m3', '2026-05-30T00:00:00.000Z', 'backfill', 0)");
    const app = await verdicts();
    expect(app).toEqual(["m1:0", "m2:1", "m3:0"]);
    const totals = JSON.parse(JSON.stringify(await owner.recomputeAllTimeStats()));
    await owner.rebuildHomePayload();

    await q("UPDATE plays SET skipped = 1 WHERE track_id = 'm1'");
    await q("UPDATE plays SET skipped = 0 WHERE track_id = 'm2'");
    await q("UPDATE plays SET skipped = NULL WHERE track_id = 'm3' AND context_type IS NULL");
    await q("UPDATE meta SET value = '{\"plays\":0}' WHERE key = 'alltime_stats'");
    const seq = Number(await meta("write_seq"));

    const dry = runScript("migrate-skip-rule.mjs", [], { db: false });
    expect(dry.status, dry.out).toBe(0);
    expect(dry.out).toMatch(/verdicts to write\s+3 /);
    expect(await verdicts()).toEqual(["m1:1", "m2:0", "m3:null"]);
    // The dry run leaves meta alone too: the payload stays, write_seq does not move and the
    // scrambled totals are not rewritten (finding 70408-2).
    expect(await meta("home_payload")).not.toBeNull();
    expect(Number(await meta("write_seq"))).toBe(seq);
    expect(await meta("alltime_stats")).toBe('{"plays":0}');

    const apply = runScript("migrate-skip-rule.mjs", ["--apply"], { db: false });
    expect(apply.status, apply.out).toBe(0);
    expect(apply.out).toContain("applied: 3 verdicts written; re-read disagreements: 0");
    expect(await verdicts()).toEqual(app);
    const stored = JSON.parse(String(await meta("alltime_stats")));
    for (const k of ["plays", "uniqueTracks", "durationMs", "since"]) expect(stored[k], k).toEqual(totals[k]);
    expect(await meta("home_payload")).toBeNull();
    expect(Number(await meta("write_seq"))).toBe(seq + 1);
    const v = runScript("verify-derived.mjs", [], { db: false });
    expect(verifyLine(v.out, "skipped"), v.out).toMatch(/^skipped\s+OK/);
    expect(verifyLine(v.out, "alltime_stats"), v.out).toMatch(/^alltime_stats\s+OK/);

    const again = runScript("migrate-skip-rule.mjs", ["--apply"], { db: false });
    expect(again.out).toMatch(/verdicts to write\s+0 /);
  }, 60_000);
});
