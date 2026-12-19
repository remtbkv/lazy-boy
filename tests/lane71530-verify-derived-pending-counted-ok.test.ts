// Lane 71530, findings 71480-1 and 71492-1 (decided by lane 71590, DECIDED.md Q93): verify-derived
// reports a pending (NULL) listened_ms as OK with a count, keeps FAIL for a wrong value, and keeps
// counting a pending verdict in the listened_ms sum. The store is the one tests/lane8112-import-alltime-stale.test.ts
// builds: two landed plays and an import between them, so all four plays wait for the next skip pass.
//
// [Lane 71603's port onto mu/deploy-p4a: main's import tail deletes meta.alltime_stats (lane 8112, b7ef044b),
// which this line lacks. Here it sets alltime_dirty and keeps the stored totals (2 plays, 360000 ms), so right
// after the import alltime_stats and listened_ms_sum FAIL on those stale totals until the next harvest
// recomputes them, and the first two cases exit 1. Their listened_ms pins are main's, unchanged.]
import { describe, expect, it } from "vitest";
import { ownerStore } from "./owner-store";
import { exportRow, play, q, runScript, verifyLine, writeExport } from "./lane8112-helpers";

const owner = ownerStore();
const D = "2026-07-09";
const verify = () => runScript("verify-derived.mjs", [], { db: false });
const failing = (out: string) => out.split("\n").filter((l) => /^\w+\s+FAIL\s/.test(l)).map((l) => l.split(/\s+/)[0]);

// The cases share one store and build on each other, so they keep file order.
describe("71480-1, 71492-1: verify-derived and pending rows", { shuffle: false }, () => {
  it("right after an import, the pending listened_ms rows are an OK with their count", async () => {
    await owner.recordPlays([play("a", `${D}T09:00:00.000Z`)]);
    await owner.recordPlays([play("b", `${D}T13:00:00.000Z`)]);
    await owner.recomputeAllTimeStats();
    const dir = writeExport("pending", [exportRow("n1", `${D}T10:00:00Z`, 180_000), exportRow("n2", `${D}T10:03:00Z`, 180_000)]);
    expect(runScript("import-extended-history.mjs", [dir, "--window", `${D}T09:30:00Z/${D}T12:00:00Z`]).out).toContain("2 inserted");
    const v = verify();
    expect(failing(v.out), v.out).toEqual(["alltime_stats", "listened_ms_sum"]); // this line: the stale totals
    expect(verifyLine(v.out, "alltime_stats"), v.out).toMatch(/^alltime_stats\s+FAIL\s+plays: recomputed=4 stored=2 /);
    expect(verifyLine(v.out, "listened_ms"), v.out).toMatch(/^listened_ms\s+OK\s+0 plays agree \| 4 pending \(NULL\) of 4 plays$/);
    expect(v.status, v.out).toBe(1);
  }, 60_000);

  it("a wrong non-NULL value beside pending rows is still a FAIL naming it, exit 1", async () => {
    await q("UPDATE plays SET listened_ms = 1 WHERE track_id = 'a'");
    try {
      const v = verify();
      expect(failing(v.out), v.out).toEqual(["alltime_stats", "listened_ms", "listened_ms_sum"]); // this line: the stale totals
      expect(verifyLine(v.out, "listened_ms"), v.out).toBe(
        `${"listened_ms".padEnd(17)} FAIL       1 of 4 plays disagree with the chain; examples: played_at=${D}T09:00:00.000Z track=a stored=1 live=180000 | 3 pending (NULL) of 4 plays`,
      );
      expect(v.status, v.out).toBe(1);
    } finally {
      await q("UPDATE plays SET listened_ms = NULL WHERE track_id = 'a'");
    }
  }, 60_000);

  it("a pending verdict stays counted in the listened_ms sum: OK, exit 0", async () => {
    await owner.recordPlays([play("c", `${D}T15:00:00.000Z`)]); // the tick whose skip pass rules the pending plays
    await owner.recomputeAllTimeStats();
    const ruled = await q("SELECT track_id AS t, skipped AS s, listened_ms AS ms FROM plays ORDER BY played_at");
    expect(ruled.map((r) => `${r.t}:${r.s}:${r.ms}`)).toEqual([
      "a:0:180000",
      "n1:0:600000", // an imported track has no duration: the 10-min fallback, under the 1 h gap
      "n2:0:180000",
      "b:0:180000",
      "c:0:180000",
    ]);
    await q("UPDATE plays SET skipped = NULL WHERE track_id = 'n1'");
    const v = verify();
    expect(failing(v.out), v.out).toEqual([]);
    expect(verifyLine(v.out, "listened_ms_sum"), v.out).toMatch(/^listened_ms_sum\s+OK\s+SUM\(listened_ms\)=1320000 = alltime_stats\.durationMs over 5 counted plays \(0 NULL\)$/);
    expect(verifyLine(v.out, "skipped"), v.out).toContain("NULLs: 1");
    expect(v.status, v.out).toBe(0);
  }, 60_000);
});
