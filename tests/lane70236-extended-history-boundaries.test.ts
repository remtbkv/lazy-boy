// Lane 70236 (finding 70209-2): the boundaries of scripts/import-extended-history.mjs. A row of
// exactly MIN_MS_PLAYED (30 s) is kept; a row exactly SAME_PLAY_MS (5 s) from a stored play of the
// same track is that play; a row stamped on a window bound is left out (the bounds are stored plays);
// the stored read reaches SAME_PLAY_MS past each bound, so a twin just outside the window dedupes.
// Ported from lane 70209's audit cases E2-E7. The control (a 31 s row 6 s from a stored play, well
// inside the window) is imported under every one of those mutants. Each case runs the real script as
// a child process against this file's throwaway store (tests/setup.ts); no store URL, token or network.
import { beforeAll, describe, expect, it } from "vitest";
import { ownerStore } from "./owner-store";
import { exportRow, play, runScript, writeExport } from "./lane8112-helpers";

const owner = ownerStore();
const imp = (dir: string, window: string) => runScript("import-extended-history.mjs", [dir, "--window", window]).out;

describe("import-extended-history boundaries (lane 70236, finding 70209-2)", () => {
  // The store's schema is created by the app's first write; the scripts never create it.
  beforeAll(async () => {
    await owner.recordPlays([play("seed", "2026-07-01T10:00:00.000Z")]);
  });

  it("control: imports a 31 s row 6 s from a stored play of the same track, inside the window", async () => {
    const D = "2026-07-19";
    await owner.recordPlays([play("ctl", `${D}T10:00:00.000Z`)]);
    const dir = writeExport("l70236ctl", [exportRow("ctl", `${D}T10:00:06Z`, 31_000)]);
    expect(imp(dir, `${D}T09:00:00Z/${D}T12:00:00Z`)).toContain("1 inserted");
  });

  it("imports a row of exactly 30 s (the header's ms_played >= 30 s)", () => {
    const D = "2026-07-20";
    const dir = writeExport("l70236e30", [exportRow("e30", `${D}T10:00:00Z`, 30_000)]);
    expect(imp(dir, `${D}T09:00:00Z/${D}T12:00:00Z`)).toContain("1 inserted");
  });

  it("treats a row exactly 5 s from a stored play of the same track as that play", async () => {
    const D = "2026-07-21";
    await owner.recordPlays([play("same", `${D}T10:00:00.000Z`)]);
    const dir = writeExport("l70236e5s", [exportRow("same", `${D}T10:00:05Z`)]);
    expect(imp(dir, `${D}T09:00:00Z/${D}T12:00:00Z`)).toContain("0 inserted");
  });

  it("imports nothing stamped exactly on a window bound (the bounds are stored plays)", () => {
    const D = "2026-07-22";
    const dir = writeExport("l70236bound", [exportRow("b1", `${D}T09:00:00Z`), exportRow("b2", `${D}T12:00:00Z`)]);
    expect(imp(dir, `${D}T09:00:00Z/${D}T12:00:00Z`)).toContain("0 inserted");
  });

  it("dedupes against a stored play just BEFORE the window start", async () => {
    const D = "2026-07-23";
    await owner.recordPlays([play("lo", `${D}T08:59:57.000Z`)]);
    const dir = writeExport("l70236lo", [exportRow("lo", `${D}T09:00:01Z`)]);
    expect(imp(dir, `${D}T09:00:00Z/${D}T12:00:00Z`)).toContain("0 inserted");
  });

  it("dedupes against a stored play just AFTER the window end", async () => {
    const D = "2026-07-24";
    await owner.recordPlays([play("hi", `${D}T12:00:03.000Z`)]);
    const dir = writeExport("l70236hi", [exportRow("hi", `${D}T11:59:59Z`)]);
    expect(imp(dir, `${D}T09:00:00Z/${D}T12:00:00Z`)).toContain("0 inserted");
  });
});
