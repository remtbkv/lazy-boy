// Lane 70239 review of 58290ec (finding 70209-2). The lane's margin cases put the stored twin 3 s
// outside the window (08:59:57 before a 09:00 start, 12:00:03 after a 12:00 end), so a stored read
// whose margin shrinks from SAME_PLAY_MS to 3 s (import-extended-history.mjs:112-113, mutants I1
// and I2) passes every related test. With the export's second resolution the farthest twin that
// can match sits 4 s outside the bound, 5 s from a row 1 s inside it; these cases sit there.
// Green at main, red on I1 and I2. Same helpers and pattern as lane 70236's file.
import { beforeAll, describe, expect, it } from "vitest";
import { ownerStore } from "./owner-store";
import { exportRow, play, runScript, writeExport } from "./lane8112-helpers";

const owner = ownerStore();
const imp = (dir: string, window: string) => runScript("import-extended-history.mjs", [dir, "--window", window]).out;

describe("import-extended-history stored-read margins at their farthest twin (review 70239)", () => {
  beforeAll(async () => {
    await owner.recordPlays([play("seed", "2026-07-01T10:00:00.000Z")]);
  });

  it("I1: dedupes against a stored play 4 s before the window start, 5 s from a row 1 s inside it", async () => {
    const D = "2026-07-25";
    await owner.recordPlays([play("lo4", `${D}T08:59:56.000Z`)]);
    const dir = writeExport("l70239lo4", [exportRow("lo4", `${D}T09:00:01Z`)]);
    expect(imp(dir, `${D}T09:00:00Z/${D}T12:00:00Z`)).toContain(" 0 inserted");
  });

  it("I2: dedupes against a stored play 4 s after the window end, 5 s from a row 1 s inside it", async () => {
    const D = "2026-07-26";
    await owner.recordPlays([play("hi4", `${D}T12:00:04.000Z`)]);
    const dir = writeExport("l70239hi4", [exportRow("hi4", `${D}T11:59:59Z`)]);
    expect(imp(dir, `${D}T09:00:00Z/${D}T12:00:00Z`)).toContain(" 0 inserted");
  });

  it("control: a row 6 s from a stored play outside the window is imported", async () => {
    const D = "2026-07-27";
    await owner.recordPlays([play("lo6", `${D}T08:59:55.000Z`)]);
    const dir = writeExport("l70239lo6", [exportRow("lo6", `${D}T09:00:01Z`)]);
    expect(imp(dir, `${D}T09:00:00Z/${D}T12:00:00Z`)).toContain(" 1 inserted");
  });
});
