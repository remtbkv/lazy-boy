// Lane 8095, finding 8095-1: import-extended-history.mjs writes each new track with
// duration_ms NULL (scripts/import-extended-history.mjs:134-135), skip-rule.ts:36 rules a play
// of unknown duration "not skipped", and nothing re-opens that verdict when the duration later
// arrives (a later sync of the same song, or the library scan, upserts it). So a song skipped
// during an outage keeps counting as a listen, and verify-derived reports the store as wrong.
// Known answer: a 200 s song that ran 45 s after the previous play's end is a skip (45/200 =
// 22.5% < SKIP_FRACTION 0.4), exactly as if the sync had captured it.
import { describe, expect, it } from "vitest";
import { isSkip } from "@/lib/skip-rule";
import { ownerStore } from "./owner-store";
import { exportRow, play, q, runScript, skippedAt, verifyLine, writeExport } from "./lane8111-helpers";

const owner = ownerStore();
const D = "2026-07-08";

describe("8095-1: an imported play's verdict once its duration is known", () => {
  it("is ruled from the song's real duration, and verify-derived agrees", async () => {
    await owner.recordPlays([play("p0", `${D}T10:00:00.000Z`, 200_000)]);
    // The export says "nd" ended 45 s after p0 ended, having played 45 s.
    const dir = writeExport("nd", [exportRow("nd", `${D}T10:00:45Z`, 45_000)]);
    expect(runScript("import-extended-history.mjs", [dir, "--window", `${D}T09:00:00Z/${D}T12:00:00Z`]).out).toContain(
      "1 inserted",
    );
    expect((await q("SELECT duration_ms AS d FROM tracks WHERE id = 'nd'"))[0].d).toBeNull();
    // The next 2-min tick lands some other play and rules every pending verdict.
    await owner.recordPlays([play("q", `${D}T12:30:00.000Z`, 200_000)]);
    // Later, Rem plays "nd" again; the sync writes the song's duration into its track row.
    await owner.recordPlays([play("nd", `${D}T13:00:00.000Z`, 200_000)]);
    expect((await q("SELECT duration_ms AS d FROM tracks WHERE id = 'nd'"))[0].d).toBe(200_000);

    const want = isSkip(`${D}T10:00:00.000Z`, `${D}T10:00:45.000Z`, 200_000);
    expect(want).toBe(1);
    const v = runScript("verify-derived.mjs", [], { db: false });
    console.log(v.out);
    expect(await skippedAt(`${D}T10:00:45.000Z`, "nd")).toBe(want);
    expect(verifyLine(v.out, "skipped")).toMatch(/^skipped\s+OK/);
  });
});
