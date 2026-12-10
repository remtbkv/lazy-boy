// Lane 70235 (finding 70209-1, hand mutants T11 and T13 of lane 70209): import-tail's run-edge
// re-open (scripts/import-tail.mjs importTailStmts) for the neighbours the existing import tests
// never build. Every stored play in tests/import-scripts.test.ts is context-less, so narrowing
// NOT_BACKFILL to `(context_type IS NULL)` (T11) passed; no fixture stores a play at an inserted
// stamp, so emptying the tie-mate arm `played_at IN (?, ?) AND ${NOT_BACKFILL}` (T13) passed.
//
// Each case runs the real import-extended-history.mjs (it closes with importTailStmts) as a child
// process against this file's throwaway store (tests/setup.ts) through the lane 8095/8112 helpers;
// no store URL, token or network. Each case keeps to its own day, so no case's plays neighbour
// another's.
import { beforeAll, describe, expect, it } from "vitest";
import { type PlayRecord } from "@/lib/db";
import { ownerStore } from "./owner-store";
import { exportRow, play, runScript, skippedAt, writeExport } from "./lane8112-helpers";

const owner = ownerStore();
const imp = (dir: string, window: string) => runScript("import-extended-history.mjs", [dir, "--window", window]).out;
const from = (r: PlayRecord, contextType: string, contextUri: string): PlayRecord => ({ ...r, contextType, contextUri });

describe("import-tail run edges (lane 70235, finding 70209-1)", () => {
  // The store's schema is created by the app's first write; the scripts never create it.
  beforeAll(async () => {
    await owner.recordPlays([play("seed", "2026-08-01T10:00:00.000Z")]);
  });

  it("control: re-opens context-less neighbours on both sides of a run", async () => {
    const D = "2026-08-03";
    await owner.recordPlays([play("k0", `${D}T09:00:00.000Z`)]);
    await owner.recordPlays([play("k1", `${D}T10:00:00.000Z`)]);
    await owner.recordPlays([play("k2", `${D}T10:30:00.000Z`)]);
    expect(await skippedAt(`${D}T10:00:00.000Z`)).toBe(0);
    expect(await skippedAt(`${D}T10:30:00.000Z`)).toBe(0);
    const dir = writeExport("l70235ctl", [exportRow("kn", `${D}T10:10:00Z`)]);
    expect(imp(dir, `${D}T09:30:00Z/${D}T12:00:00Z`)).toContain("1 inserted");
    expect(await skippedAt(`${D}T10:00:00.000Z`)).toBeNull();
    expect(await skippedAt(`${D}T10:30:00.000Z`)).toBeNull();
    expect(await skippedAt(`${D}T09:00:00.000Z`)).toBe(0);
  });

  it("re-opens a run's neighbours played from an album (before) and a playlist (after)", async () => {
    const D = "2026-08-04";
    await owner.recordPlays([play("c0", `${D}T09:00:00.000Z`)]);
    await owner.recordPlays([from(play("c1", `${D}T10:00:00.000Z`), "album", "spotify:album:alx")]);
    await owner.recordPlays([from(play("c2", `${D}T10:30:00.000Z`), "playlist", "spotify:playlist:plx")]);
    expect(await skippedAt(`${D}T10:00:00.000Z`)).toBe(0);
    expect(await skippedAt(`${D}T10:30:00.000Z`)).toBe(0);
    const dir = writeExport("l70235ctx", [exportRow("cn", `${D}T10:10:00Z`)]);
    expect(imp(dir, `${D}T09:30:00Z/${D}T12:00:00Z`)).toContain("1 inserted");
    // c2's predecessor is now the import, so its verdict is pending again; c1 is re-opened too.
    expect(await skippedAt(`${D}T10:30:00.000Z`)).toBeNull();
    expect(await skippedAt(`${D}T10:00:00.000Z`)).toBeNull();
    // A play beyond the run's edges keeps its verdict.
    expect(await skippedAt(`${D}T09:00:00.000Z`)).toBe(0);
  });

  it("re-opens a stored play at the same instant as an insert (its tie-mate)", async () => {
    const D = "2026-08-05";
    await owner.recordPlays([play("p", `${D}T09:00:00.000Z`)]);
    await owner.recordPlays([play("zz", `${D}T10:00:00.000Z`)]);
    expect(await skippedAt(`${D}T10:00:00.000Z`, "zz")).toBe(0);
    // "aa" sorts before "zz" at the same played_at, so it becomes zz's predecessor. The
    // predecessor and successor arms compare strictly, so only the tie-mate arm reaches zz.
    const dir = writeExport("l70235tie", [exportRow("aa", `${D}T10:00:00Z`)]);
    expect(imp(dir, `${D}T09:30:00Z/${D}T12:00:00Z`)).toContain("1 inserted");
    expect(await skippedAt(`${D}T10:00:00.000Z`, "zz")).toBeNull();
  });
});
