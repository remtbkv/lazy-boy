// Lane 8095, finding 8095-2: an import batch closes with import-tail.mjs, which re-opens
// verdicts, bumps write_seq and drops home_payload (scripts/import-tail.mjs:58-72) but leaves
// meta.alltime_stats as it was. getAllTimeStats (src/lib/db.ts) serves that meta row whenever it
// exists, and recordPlays refreshes it only when a later tick lands a play at least 10 minutes
// after the last recompute (maybeRecomputeAllTimeStats), else the 09:00 UTC daily heal. So the
// All-time card leaves out every imported play until then, and verify-derived run right after
// the import (the natural check) reports alltime_stats FAIL.
import { describe, expect, it } from "vitest";
import { ownerStore } from "./owner-store";
import { captured, exportRow, play, runScript, verifyLine, writeDump, writeExport } from "./lane8112-helpers";

const owner = ownerStore();

// The extended-history case's plays=4 holds only before the backstop case adds plays, so the cases keep file order (70793-3).
describe("8095-2: the all-time totals after an import", { shuffle: false }, () => {
  it("count the imported plays (extended history)", async () => {
    const D = "2026-07-09";
    await owner.recordPlays([play("a", `${D}T09:00:00.000Z`)]);
    await owner.recordPlays([play("b", `${D}T13:00:00.000Z`)]);
    const before = (await owner.recomputeAllTimeStats()).plays;
    const dir = writeExport("alltime", [
      exportRow("n1", `${D}T10:00:00Z`, 180_000),
      exportRow("n2", `${D}T10:03:00Z`, 180_000),
    ]);
    expect(runScript("import-extended-history.mjs", [dir, "--window", `${D}T09:30:00Z/${D}T12:00:00Z`]).out).toContain(
      "2 inserted",
    );
    const v = runScript("verify-derived.mjs", [], { db: false });
    console.log(v.out);
    expect((await owner.getAllTimeStats()).plays).toBe(before + 2);
    // Lane 8112: the tail drops the cached row (finding 8095-2's fix), so verify-derived right
    // after the import reports its cold state with the right count, not FAIL.
    // getAllTimeStats above re-caches it, so a second run reads OK.
    // Lane 71480: in a store with plays.listened_ms (schema 2) the imported plays and the run's
    // two edges are pending until the next pass rules them. Lane 71481's rule counted a pending
    // listened_ms as a FAIL, so this run exited 1 on that line alone; lane 71530 (finding 71480-1,
    // decided by lane 71590) reports it as an OK with the count, so the run exits 0.
    const failing = v.out.split("\n").filter((l) => /^\w+\s+FAIL\s/.test(l)).map((l) => l.split(/\s+/)[0]);
    expect(failing, v.out).toEqual([]);
    expect(verifyLine(v.out, "listened_ms")).toMatch(/OK\s+0 plays agree \| 4 pending \(NULL\) of 4 plays$/);
    expect(v.status, v.out).toBe(0);
    expect(verifyLine(v.out, "alltime_stats")).toMatch(/^alltime_stats\s+NOT-CACHED .*\bplays=4 /);
    expect(verifyLine(runScript("verify-derived.mjs", [], { db: false }).out, "alltime_stats")).toMatch(/^alltime_stats\s+OK/);
  }, 60_000);

  it("count the imported plays (backstop replay)", async () => {
    const D = "2026-07-10";
    await owner.recordPlays([play("c", `${D}T09:00:00.000Z`, 300_000)]);
    const before = (await owner.recomputeAllTimeStats()).plays;
    const dump = writeDump("alltime.jsonl", [captured("r1", `${D}T10:00:00.000Z`), captured("r2", `${D}T10:05:00.000Z`)]);
    expect(runScript("backfill-from-backstop.mjs", [dump]).out).toContain("2 inserted");
    expect((await owner.getAllTimeStats()).plays).toBe(before + 2);
  });
});
