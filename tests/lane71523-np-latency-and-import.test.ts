// Lane 71523 (findings 71360-1 and 71360-2): two script paths no test reached.
// 71360-1: scripts/np-latency.mjs joinVerdicts with a handoff whose play is the first stored play
// (ordered[0]); the store has no predecessor, so storePred is null and an empty pred= still judges.
// This happens when no play is stored in the hour before --since.
// 71360-2: scripts/import-extended-history.mjs refuses a --window whose start is not before its end
// (exit 2, "bad --window"). The script runs as a child process against tests/setup.ts's throwaway
// store; no store URL, token or network.
import { beforeAll, describe, expect, it } from "vitest";
import { joinVerdicts } from "../scripts/np-latency.mjs";
import { ownerStore } from "./owner-store";
import { exportRow, play, runScript, writeExport } from "./lane8112-helpers";

const owner = ownerStore();

describe("lane 71523: np-latency first play, import-extended-history bad --window", () => {
  // The store's schema is created by the app's first write; the scripts never create it. With it
  // in place, an importer that let T/T through would run and exit 0 ("0 inserted").
  beforeAll(async () => {
    await owner.recordPlays([play("seed", "2026-07-01T10:00:00.000Z")]);
  });

  it("joins a handoff whose play is the first stored play (no predecessor in the store)", () => {
    const iso = "2026-10-21T06:40:00.000Z";
    const t = Date.parse(iso);
    const handoffs = [{ ts: iso, event: "handoff", value: null, meta: `pv:ab12cd34|commit|id=a|at=${t}|pred=` }];
    const plays = [{ played_at: iso, track_id: "a", skipped: 0 }];
    expect(joinVerdicts(handoffs, plays)).toEqual({
      judged: 1,
      agree: 1,
      disagree: [],
      pending: { listen: 0, skip: 0 },
      excluded: [],
      unlisted: [],
    });
  });

  it("exits 2 with 'bad --window' when the window's start equals its end", () => {
    const T = "2026-07-25T10:00:00Z";
    const dir = writeExport("l71523win", [exportRow("w1", T)]);
    const r = runScript("import-extended-history.mjs", [dir, "--window", `${T}/${T}`]);
    expect(r.status).toBe(2);
    expect(r.out).toContain("bad --window");
  });
});
